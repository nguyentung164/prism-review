// Carry the same animated SVG into the empty history panel. Restored sessions
// have no landing spot, so they use the normal splash crossfade.
export function revealWorkspace(splash: HTMLElement, reduced: boolean) {
  // Removing inert starts the panel entrance, so measure its resting position first.
  const target = document.querySelector<HTMLElement>('[data-launch-scene]');
  const end = !reduced && target ? target.getBoundingClientRect() : null;
  const root = document.getElementById('root')!;
  root.inert = false;
  if (reduced) {
    splash.remove();
    return;
  }

  root.classList.add('splash-reveal');
  const image = splash.querySelector('img');
  if (image?.naturalHeight && target && end?.width && end.height) {
    const start = image.getBoundingClientRect();
    if (end.bottom <= window.innerHeight && end.top >= 0) {
      const dx = end.left + end.width / 2 - start.left - start.width / 2;
      const dy = end.top + end.height / 2 - start.top - start.height / 2;
      const ratio = image.naturalWidth / image.naturalHeight;
      const scale = Math.min(end.width, end.height * ratio) / Math.min(start.width, start.height * ratio);
      image.style.cssText = `position:fixed;left:${start.left}px;top:${start.top}px;width:${start.width}px;height:${start.height}px;object-fit:contain;pointer-events:none;z-index:2147483647`;
      document.body.append(image);
      target.style.visibility = 'hidden';
      const flight = image.animate([
        { transform: 'translate(0,0) scale(1)' },
        { transform: `translate(${dx}px,${dy}px) scale(${scale})` }
      ], { duration: 520, easing: 'cubic-bezier(.42,0,.15,1)' });
      const finish = () => {
        image.remove();
        target.style.removeProperty('visibility');
      };
      flight.onfinish = flight.oncancel = finish;
    }
  }
  splash.classList.add('leaving');
  window.setTimeout(() => {
    splash.remove();
    root.classList.remove('splash-reveal');
  }, 480);
}
