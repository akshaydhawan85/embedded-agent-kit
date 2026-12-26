import { type AgentChatElement, defineAgentChat } from '@embedded-agent-kit/component';
import { findOrder } from '../shared/orders.js';

defineAgentChat();

// --- The host page: a tiny hash-routed help center -------------------------

const views = ['orders', 'refunds', 'shipping'] as const;
type View = (typeof views)[number];

function route(): View {
  const name = location.hash.replace(/^#\/?/, '') as View;
  return views.includes(name) ? name : 'orders';
}

function render(): void {
  const current = route();
  for (const view of views) {
    document.getElementById(`view-${view}`)!.hidden = view !== current;
    document.querySelector(`nav a[href="#/${view}"]`)?.setAttribute('aria-current', view === current ? 'page' : 'false');
  }
}
window.addEventListener('hashchange', render);
render();

const orderForm = document.querySelector<HTMLFormElement>('#order-form')!;
orderForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const data = new FormData(orderForm);
  const order = findOrder(String(data.get('orderId') ?? ''));
  const email = String(data.get('email') ?? '').trim().toLowerCase();
  const out = document.querySelector('#order-result')!;
  if (!order || (email && order.email !== email)) {
    out.textContent = "We couldn't find that order. Check the number and email on your confirmation.";
    return;
  }
  const detail =
    order.status === 'shipped'
      ? `shipped with ${order.carrier}, arriving ${order.eta}`
      : order.status === 'delivered'
        ? `delivered on ${order.deliveredOn}`
        : 'being prepared';
  out.textContent = `${order.orderId} · ${order.item}: ${detail}.`;
});

const refundForm = document.querySelector<HTMLFormElement>('#refund-form')!;
refundForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const data = new FormData(refundForm);
  const out = document.querySelector('#refund-result')!;
  const order = findOrder(String(data.get('orderId') ?? ''));
  if (!order) {
    out.textContent = 'Enter a valid order number.';
    return;
  }
  if (!data.get('reason')) {
    out.textContent = 'Choose a reason for the refund.';
    return;
  }
  const ref = `R-${order.orderId.slice(1)}${String(Date.now()).slice(-3)}`;
  out.textContent = `Refund request ${ref} received for order ${order.orderId}. We'll email you within one business day.`;
  out.classList.add('success');
});

// --- Embedding the agent ---------------------------------------------------

const chat = document.querySelector<AgentChatElement>('agent-chat')!;

// A real host fetches a short-lived token for the signed-in user from its own backend.
chat.tokenProvider = () => 'demo-user-token';
chat.navigateHandler = (url) => {
  location.hash = url.hash;
};

// What the agent may touch on this page, and how. Anything else is refused.
chat.allow([
  { id: 'nav-orders', actions: ['navigate', 'highlight'] },
  { id: 'nav-refunds', actions: ['navigate', 'highlight'] },
  { id: 'nav-shipping', actions: ['navigate', 'highlight'] },
  { id: 'order-id', actions: ['fill', 'highlight'] },
  { id: 'order-email', actions: ['fill', 'highlight'] },
  { id: 'order-lookup-submit', actions: ['click', 'highlight'] },
  { id: 'order-result', actions: ['highlight'] },
  { id: 'refund-order-id', actions: ['fill', 'highlight'] },
  { id: 'refund-reason', actions: ['fill', 'highlight'] },
  { id: 'refund-amount', actions: ['fill', 'highlight'] },
  { id: 'refund-notes', actions: ['fill', 'highlight'] },
  { id: 'refund-details', actions: ['highlight'], label: 'Details' },
  { id: 'refund-submit', actions: ['click', 'highlight'] },
  { id: 'refund-express', actions: ['click'] },
  { id: 'refund-gift-card', actions: ['fill'] },
]);

chat.addEventListener('agent-action', (event) => {
  console.info('[agent-action]', (event as CustomEvent).detail);
});
