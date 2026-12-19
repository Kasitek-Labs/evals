/* Wired console — boot against the local Spectra workspace API. */
(async function wireBoot() {
  try {
    const savedShade = Number(localStorage.getItem("evals-console-shade"));
    if (savedShade >= 40 && savedShade <= 100) setShade(savedShade);
  } catch {}
  try {
    await wireLoadAllData();
  } catch (e) {
    console.error("Workspace load failed", e);
    toast("Could not load workspace data: " + e.message);
  }
  render();
})();
