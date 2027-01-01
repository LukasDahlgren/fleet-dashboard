#!/usr/bin/env node
/**
 * Guardrail validator for Fleet Dashboard services.
 *
 * Usage:
 *   node scripts/validate-service.mjs                         # validate config.json services
 *   node scripts/validate-service.mjs --file candidate.json   # validate a candidate service JSON against config.json
 *   node scripts/validate-service.mjs --probe                 # also run read-only live probes and print FleetService output
 *   node scripts/validate-service.mjs --id <serviceId>        # filter output/probing to one service
 *   node scripts/validate-service.mjs --config path/to/config.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectMacStatus } from '../hub/mac-metrics.mjs';
import { validateServicesConfig } from '../hub/services/schema.mjs';
import { createServiceRegistry, loadAdapter } from '../hub/services/registry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    configPath: process.env.FLEET_CONFIG || path.join(ROOT_DIR, 'config.json'),
    filePath: null,
    id: null,
    probe: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--config' && argv[i + 1]) opts.configPath = path.resolve(argv[++i]);
    else if (a === '--file' && argv[i + 1]) opts.filePath = path.resolve(argv[++i]);
    else if (a === '--id' && argv[i + 1]) opts.id = argv[++i];
    else if (a === '--probe') opts.probe = true;
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node scripts/validate-service.mjs [--config path] [--file candidate.json] [--id serviceId] [--probe]');
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return opts;
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

async function fetchJson(url, { timeoutMs = 3000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: ctrl.signal });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, error: err?.name === 'AbortError' ? 'Timed out' : String(err?.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

async function collectProbeMachines(machines) {
  return Promise.all(
    machines.map(async (m) => {
      if (m.type === 'local-mac') return collectMacStatus(m);
      if (m.type === 'remote-win' && m.agentUrl) {
        const res = await fetchJson(`${m.agentUrl.replace(/\/+$/, '')}/api/status`, { timeoutMs: 2500 });
        if (!res.ok || !res.data) {
          return { id: m.id, kind: 'windows', name: m.name, online: false, macAddress: m.macAddress || null, lumexUrl: m.lumexUrl || null };
        }
        return {
          id: m.id,
          kind: 'windows',
          name: m.name,
          online: true,
          macAddress: m.macAddress || null,
          lumexUrl: m.lumexUrl || null,
          gpu: res.data.gpu || null,
          sys: res.data.sys || null,
          processes: res.data.sys?.processes || null,
          topProcs: res.data.sys?.topProcs || [],
          lumex: res.data.lumex || {},
        };
      }
      if (m.type === 'remote-mac' && m.agentUrl) {
        const baseUrl = m.agentUrl.replace(/\/+$/, '');
        let res = await fetchJson(`${baseUrl}/api/status`, { timeoutMs: 2500 });
        if (!res.ok || !res.data) res = await fetchJson(`${baseUrl}/api/local-mac`, { timeoutMs: 2500 });
        if (!res.ok || !res.data) return { id: m.id, kind: 'mac', name: m.name, online: false };
        return { ...res.data, id: m.id, kind: 'mac', name: m.name, online: true };
      }
      return { id: m.id, kind: m.type, name: m.name, online: false };
    })
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const fallbackExample = path.join(ROOT_DIR, 'config.example.json');
  const configPath = fs.existsSync(opts.configPath) ? opts.configPath : fallbackExample;
  const config = readJson(configPath);
  const machines = Array.isArray(config.machines) ? config.machines : [];

  let combinedServices = Array.isArray(config.services) ? [...config.services] : [];
  let candidateIds = null;

  if (opts.filePath) {
    const candidateRaw = readJson(opts.filePath);
    const list = Array.isArray(candidateRaw) ? candidateRaw : [candidateRaw];
    candidateIds = new Set(list.map((s) => s?.id).filter(Boolean));
    // Replace existing entries with same id so editing an existing service validates cleanly.
    combinedServices = combinedServices.filter((s) => !candidateIds.has(s?.id)).concat(list);
  }

  const { services, warnings } = validateServicesConfig(combinedServices, { machines });

  // Verify any referenced adapters actually exist and export `probe`.
  for (const svc of services) {
    if (svc.adapter) {
      await loadAdapter(svc.adapter);
    }
  }

  const targetServices = services.filter((s) => {
    if (opts.id) return s.id === opts.id;
    if (candidateIds) return candidateIds.has(s.id);
    return true;
  });

  if (opts.id && targetServices.length === 0) {
    console.error(`Service "${opts.id}" not found in validated services.`);
    process.exit(1);
  }

  console.log(`OK: Validated ${services.length} configured service(s) against ${path.basename(configPath)}.`);
  for (const w of warnings) {
    console.warn(`WARN: ${w}`);
  }

  for (const svc of targetServices) {
    const mode = svc.adapter ? `adapter:${svc.adapter}` : `declarative (${svc.probes.length} probe${svc.probes.length === 1 ? '' : 's'})`;
    const ctrl = svc.control ? `control:${svc.control.type}` : 'read-only';
    console.log(`  - ${svc.id} (${svc.name}) on ${svc.machineId} [${mode}, ${ctrl}${svc.port ? `, port ${svc.port}` : ''}]`);
  }

  if (opts.probe) {
    const registry = createServiceRegistry({
      config: { ...config, services: combinedServices },
      fetchJson,
    });
    const machineSnapshots = await collectProbeMachines(machines);
    const live = await registry.collectServices(machineSnapshots);
    const filtered = live.filter((s) => {
      if (opts.id) return s.id === opts.id;
      if (candidateIds) return candidateIds.has(s.id);
      return true;
    });
    console.log('\nDry-run FleetService payload(s):');
    console.log(JSON.stringify(filtered, null, 2));
  }
}

main().catch((err) => {
  console.error(`VALIDATION FAILED: ${err.message}`);
  process.exit(1);
});
