const selector = '[data-tooltip]';
const gap = 4;
const gutter = 8;

export function mountTooltips(root) {
  const tooltip = document.createElement('div');
  tooltip.className = 'tooltip';
  tooltip.setAttribute('aria-hidden', 'true');
  tooltip.hidden = true;
  document.body.append(tooltip);

  let hovered;
  let focused;

  function render() {
    const trigger = hovered?.dataset.tooltip ? hovered : focused;
    const text = trigger?.dataset.tooltip;
    if (!text || !trigger.getClientRects().length) {
      tooltip.hidden = true;
      return;
    }

    tooltip.textContent = text;
    tooltip.hidden = false;
    const anchor = trigger.getBoundingClientRect();
    const { width, height } = tooltip.getBoundingClientRect();
    const { clientWidth, clientHeight } = document.documentElement;
    const left = anchor.left + (anchor.width - width) / 2;
    const below = anchor.bottom + gap;
    const above = anchor.top - gap - height;
    const top = below + height > clientHeight - gutter && above >= gutter ? above : below;

    tooltip.style.left = `${Math.max(gutter, Math.min(left, clientWidth - width - gutter))}px`;
    tooltip.style.top = `${Math.max(gutter, Math.min(top, clientHeight - height - gutter))}px`;
  }

  function dismiss() {
    hovered = undefined;
    focused = undefined;
    tooltip.hidden = true;
  }

  root.addEventListener('pointerover', (event) => {
    if (event.pointerType === 'touch') return;
    const trigger = event.target.closest(selector);
    if (!trigger || trigger === event.relatedTarget?.closest?.(selector)) return;
    hovered = trigger;
    render();
  });
  root.addEventListener('pointerout', (event) => {
    if (!hovered || hovered.contains(event.relatedTarget)) return;
    hovered = undefined;
    render();
  });
  root.addEventListener('focusin', (event) => {
    if (!event.target.matches(':focus-visible')) return;
    focused = event.target.closest(selector);
    render();
  });
  root.addEventListener('focusout', () => {
    focused = undefined;
    render();
  });
  root.addEventListener('scroll', dismiss, { capture: true, passive: true });
  window.addEventListener('resize', dismiss);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.isComposing) dismiss();
  });

  return (trigger, text) => {
    if (trigger.dataset.tooltip === text) return;
    trigger.dataset.tooltip = text;
    if (trigger === hovered || trigger === focused) render();
  };
}
