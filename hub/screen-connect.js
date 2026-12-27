// Shows a machine's name in Fleet on TailRemote's connecting screen, which names it after its Windows or macOS user.
// Fleet.app sets fleetMachine; on phones the name comes with the script tag. Runs before the page is ready.
{
  const machine = globalThis.fleetMachine ?? document.currentScript?.dataset.machine;
  document.addEventListener('DOMContentLoaded', () => {
    const title = document.getElementById('connectionTitle');
    const status = [...document.scripts].find((s) => s.textContent.startsWith('window.__trInitialStatus='));
    const host = status?.textContent.match(/"name":("(?:[^"\\]|\\.)*")/);
    const name = host && JSON.parse(host[1]);
    if (!title || !name || !machine) return;
    const observer = new MutationObserver(rename);
    function rename() {
      if (title.textContent.includes(name)) title.textContent = title.textContent.replace(name, () => machine);
      // Leaves out the change just made, which may have the old name in it.
      observer.takeRecords();
    }
    observer.observe(title, { childList: true, characterData: true, subtree: true });
    rename();
  });
}
