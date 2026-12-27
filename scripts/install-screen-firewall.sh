#!/bin/bash -p
# Blocks TailRemote's Direct Network port from every network, so only this Mac (the Hub) can use it.
# TailRemote can't limit that itself. The rule is checked every 5 minutes, and Fleet warns when it is missing.
# Usage:
#   sudo ./scripts/install-screen-firewall.sh --install [port]   (default 7446)
#   sudo ./scripts/install-screen-firewall.sh --uninstall
#   sudo ./scripts/install-screen-firewall.sh --allow <user>    lets the Hub, running as <user>, do both without a password
#   sudo ./scripts/install-screen-firewall.sh --disallow
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin   # runs as root without a password, so the caller's PATH must not count

label="com.lukasdahlgren.fleet-screen-firewall"
plist="/Library/LaunchDaemons/$label.plist"
dir="/Library/Application Support/FleetScreenFirewall"   # owned by root, as root runs what is in it
anchor="com.apple/fleet-screen"                          # macOS's own pf.conf evaluates com.apple/*
helper="/Library/PrivilegedHelperTools/$label"            # a copy only root can change, the only thing --allow lets run
sudoers="/etc/sudoers.d/fleet-screen-firewall"
action="${1:-}"
port=7446

case "$action" in
  --install) port="${2:-7446}" ;;
  --uninstall|--allow|--disallow) ;;
  *) echo "Usage: sudo $0 --install [port] | --uninstall | --allow <user> | --disallow" >&2; exit 2 ;;
esac
[ "$(id -u)" = 0 ] || { echo "Run this with sudo." >&2; exit 1; }
[[ "$port" =~ ^[0-9]{4,5}$ ]] && [ "$port" -ge 1024 ] && [ "$port" -le 65535 ] || { echo "The port must be from 1024 to 65535." >&2; exit 2; }

if [ "$action" = --allow ]; then
  user="${2:-}"
  [[ "$user" =~ ^[A-Za-z0-9_][A-Za-z0-9_-]*$ ]] && id -u "$user" >/dev/null 2>&1 || { echo "Name the user the Hub runs as." >&2; exit 2; }
  install -d -o root -g wheel -m 1755 "$(dirname "$helper")"
  install -o root -g wheel -m 755 "$0" "$helper"
  new="$(mktemp /tmp/fleet-sudoers.XXXXXX)"
  trap 'rm -f "$new"' EXIT
  echo "$user ALL=(root) NOPASSWD: $helper --install $port, $helper --uninstall" > "$new"
  visudo -cqf "$new" || { echo "The sudo rule is not valid." >&2; exit 1; }
  install -o root -g wheel -m 440 "$new" "$sudoers"
  echo "Fleet can now add and remove the firewall rule for port $port by itself."
  exit 0
fi
if [ "$action" = --disallow ]; then
  rm -f "$sudoers" "$helper"
  echo "Fleet can no longer change the firewall rule by itself."
  exit 0
fi

launchctl bootout "system/$label" 2>/dev/null || true

if [ "$action" = --uninstall ]; then
  /sbin/pfctl -q -a "$anchor" -F rules 2>/dev/null || true
  # Lets macOS turn the packet filter off again, unless something else uses it.
  if [ -s "$dir/token" ]; then /sbin/pfctl -q -X "$(cat "$dir/token")" 2>/dev/null || true; fi
  rm -f "$plist" "$dir/apply.sh" "$dir/status" "$dir/token"
  rmdir "$dir" 2>/dev/null || true
  echo "Removed the rule. If Direct Network is on, its port is open to your networks again."
  exit 0
fi

install -d -o root -g wheel -m 755 "$dir"
cat > "$dir/apply.sh" <<APPLY
#!/bin/bash
# Installed by Fleet's scripts/install-screen-firewall.sh. Puts the rule back if it is gone, then notes that it works.
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
status="$dir/status"
fail() { rm -f "\$status"; echo "\$1" >&2; exit 1; }
# Only 127.0.0.1 stays open. Tailscale hands traffic for this Mac's own network address over on lo0, so lo0 needs rules too.
pfctl -q -a "$anchor" -f - 2>/dev/null <<RULES || fail "The rules did not load."
block drop in quick on ! lo0 proto tcp from any to any port $port
block drop in quick on lo0 inet proto tcp from any to ! 127.0.0.1 port $port
block drop in quick on lo0 inet6 proto tcp from any to any port $port
RULES
pfctl -s info 2>/dev/null | grep -q '^Status: Enabled' || pfctl -E 2>&1 | sed -n 's/^Token : //p' > "$dir/token"
pfctl -s info 2>/dev/null | grep -q '^Status: Enabled' || fail "The firewall is off."
pfctl -s rules 2>/dev/null | grep -q '^anchor "com.apple/\*"' || fail "The main rules don't include com.apple/*."
[ "\$(pfctl -a "$anchor" -s rules 2>/dev/null | grep -c '^block drop in quick on .*lo0 .*port = $port\$')" = 3 ] || fail "The rules are missing."
echo "$port \$(date +%s)" > "\$status.new" && chmod 644 "\$status.new" && mv "\$status.new" "\$status"
APPLY
chown root:wheel "$dir/apply.sh"
chmod 755 "$dir/apply.sh"

cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key><array><string>$dir/apply.sh</string></array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>300</integer>
</dict>
</plist>
PLIST
chown root:wheel "$plist"
chmod 644 "$plist"

rm -f "$dir/status"
"$dir/apply.sh"
launchctl bootstrap system "$plist"
echo "Port $port is blocked from every network. Only 127.0.0.1 can still use it."
