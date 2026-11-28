/**
 * Show one panel of a multi-step screen at a time.
 * The heading of panel `x` has the ID `x-heading` and receives focus on every step change.
 * @param {Document} doc
 * @param {{ panels: string[], indicatorId?: string }} options
 * @returns {{ current: () => number, go: (step: number) => void }}
 */
export function createStepFlow(doc, { panels, indicatorId }) {
  let step = 1;

  function render() {
    panels.forEach((id, index) => {
      const panel = doc.getElementById(id);
      if (panel) {
        panel.hidden = index + 1 !== step;
      }
    });
    const indicator = indicatorId ? doc.getElementById(indicatorId) : null;
    if (indicator) {
      indicator.textContent = `Step ${step} of ${panels.length}`;
    }
  }

  render();

  return {
    current: () => step,
    go(next) {
      step = Math.min(Math.max(next, 1), panels.length);
      render();
      doc.getElementById(`${panels[step - 1]}-heading`)?.focus?.();
    },
  };
}
