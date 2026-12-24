/**
 * Puts keyboard focus back after an action has redrawn the page. Pressing a button that is switched off while its
 * request runs, or that goes away afterwards, leaves focus at the top of the page, so someone using a keyboard has to
 * find their place again. Focus that is somewhere useful already is left alone. The first of these still there gets it.
 */
export function restoreFocus(...to: (Element | null | undefined)[]) {
  requestAnimationFrame(() =>
    setTimeout(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      const el = to.find((x) => x?.isConnected && !(x as HTMLButtonElement).disabled);
      (el as HTMLElement | undefined)?.focus({ preventScroll: true });
    }),
  );
}
