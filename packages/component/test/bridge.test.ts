import type { UiAction } from '@embedded-agent-kit/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type AllowRule, PageBridge, roleOf } from '../src/bridge.js';

const page = /* html */ `
  <nav>
    <a href="#/orders" data-agent-id="nav-orders">Orders</a>
    <a href="#/refunds" data-agent-id="nav-refunds">Refunds</a>
    <a href="https://elsewhere.example/" data-agent-id="nav-external">Partner site</a>
  </nav>
  <form id="refund">
    <label>Order <input data-agent-id="refund-order-id" pattern="[A-Z][0-9]{4}" maxlength="5" /></label>
    <label>Email <input type="email" data-agent-id="refund-email" /></label>
    <label>Amount <input type="number" min="1" max="500" data-agent-id="refund-amount" /></label>
    <label>Date <input type="date" min="2026-01-01" data-agent-id="refund-date" /></label>
    <label>Reason
      <select data-agent-id="refund-reason">
        <option value="">Choose…</option>
        <option value="damaged">Item arrived damaged</option>
        <option value="late">Arrived late</option>
        <option value="other" disabled>Other</option>
      </select>
    </label>
    <label>Keep me posted <input type="checkbox" data-agent-id="refund-updates" /></label>
    <label>Notes <textarea data-agent-id="refund-notes"></textarea></label>
    <label>Password <input type="password" data-agent-id="account-password" /></label>
    <label>Card <input autocomplete="cc-number" data-agent-id="card-number" /></label>
    <input readonly value="R-1" data-agent-id="refund-ref" />
    <fieldset disabled><input data-agent-id="locked-field" /></fieldset>
    <button type="submit" data-agent-id="refund-submit">Submit refund</button>
  </form>
  <section data-agent-id="refund-details">Refund details</section>
  <button type="button" data-agent-id="hidden-button" style="display:none">Hidden</button>
  <div hidden><button type="button" data-agent-id="inside-hidden">Inside hidden</button></div>
  <button type="button" data-agent-id="aria-hidden" aria-hidden="true">Aria hidden</button>
  <button type="button" data-agent-id="invisible" style="visibility:hidden">Invisible</button>
  <button type="button" data-agent-id="disabled-button" disabled>Disabled</button>
  <button type="button" data-agent-id="aria-disabled" aria-disabled="true">Aria disabled</button>
  <button type="button" data-agent-id="delete-account" data-agent-effect="mutating">Delete account</button>
  <button type="button" data-agent-id="copy-link">Copy link</button>
  <button type="button" data-agent-id="dupe">One</button>
  <button type="button" data-agent-id="dupe">Two</button>
  <div role="tab" data-agent-id="tab-shipping">Shipping</div>
  <input data-agent-id="not-in-allowlist" />
`;

const rules: AllowRule[] = [
  { id: 'nav-orders', actions: ['navigate', 'highlight'] },
  { id: 'nav-refunds', actions: ['navigate'] },
  { id: 'nav-external', actions: ['navigate', 'click'] },
  ...['refund-order-id', 'refund-email', 'refund-amount', 'refund-date', 'refund-reason', 'refund-updates', 'refund-notes'].map(
    (id): AllowRule => ({ id, actions: ['fill', 'highlight'] }),
  ),
  { id: 'account-password', actions: ['fill'] },
  { id: 'card-number', actions: ['fill'] },
  { id: 'refund-ref', actions: ['fill'] },
  { id: 'locked-field', actions: ['fill'] },
  { id: 'refund-submit', actions: ['click', 'highlight'] },
  { id: 'refund-details', actions: ['highlight'] },
  ...['hidden-button', 'inside-hidden', 'aria-hidden', 'invisible', 'disabled-button', 'aria-disabled', 'delete-account', 'copy-link', 'dupe'].map(
    (id): AllowRule => ({ id, actions: ['click'] }),
  ),
  { id: 'missing', actions: ['click'] },
  { role: 'tab', actions: ['click'] },
];

let n = 0;
const fill = (targetId: string, value: string): UiAction => ({ actionId: `a${++n}`, kind: 'fill', targetId, value });
const click = (targetId: string): UiAction => ({ actionId: `a${++n}`, kind: 'click', targetId });
const navigate = (targetId: string): UiAction => ({ actionId: `a${++n}`, kind: 'navigate', targetId });
const highlight = (targetId: string): UiAction => ({ actionId: `a${++n}`, kind: 'highlight', targetId });

function setup(overrides: Partial<ConstructorParameters<typeof PageBridge>[0]> = {}) {
  const confirm = vi.fn(async () => true);
  const navigateSpy = vi.fn();
  const highlightSpy = vi.fn();
  const bridge = new PageBridge({
    rules,
    confirm,
    navigate: navigateSpy,
    highlight: highlightSpy,
    geometry: 'skip',
    scope: () => ({ enabled: true, kinds: ['navigate', 'highlight', 'fill', 'click'] }),
    ...overrides,
  });
  return { bridge, confirm, navigateSpy, highlightSpy };
}

const el = <T extends HTMLElement = HTMLInputElement>(id: string) => document.querySelector<T>(`[data-agent-id="${id}"]`)!;

beforeEach(() => {
  document.body.innerHTML = page;
});

describe('page bridge: allowed actions', () => {
  it('fills a text field through the native setter and fires input and change', async () => {
    const { bridge } = setup();
    const events: string[] = [];
    el('refund-order-id').addEventListener('input', () => events.push('input'));
    el('refund-order-id').addEventListener('change', () => events.push('change'));
    const result = await bridge.execute(fill('refund-order-id', 'A1002'));
    expect(result.outcome).toBe('executed');
    expect(el('refund-order-id').value).toBe('A1002');
    expect(events).toEqual(['input', 'change']);
  });

  it('fills selects by value or visible text, checkboxes, numbers, dates and textareas', async () => {
    const { bridge } = setup();
    expect((await bridge.execute(fill('refund-reason', 'Item arrived damaged'))).outcome).toBe('executed');
    expect(el<HTMLSelectElement>('refund-reason').value).toBe('damaged');
    expect((await bridge.execute(fill('refund-reason', 'late'))).outcome).toBe('executed');
    expect((await bridge.execute(fill('refund-updates', 'true'))).outcome).toBe('executed');
    expect(el('refund-updates').checked).toBe(true);
    expect((await bridge.execute(fill('refund-amount', '42.50'))).outcome).toBe('executed');
    expect((await bridge.execute(fill('refund-date', '2026-03-04'))).outcome).toBe('executed');
    expect((await bridge.execute(fill('refund-email', 'sam@example.com'))).outcome).toBe('executed');
    expect((await bridge.execute(fill('refund-notes', 'Box was crushed.\nPhotos attached.'))).outcome).toBe('executed');
  });

  it('navigates same-origin links and highlights elements', async () => {
    const { bridge, navigateSpy, highlightSpy } = setup();
    expect(await bridge.execute(navigate('nav-refunds'))).toEqual({ actionId: `a${n}`, outcome: 'executed' });
    expect(navigateSpy.mock.calls[0]![0].hash).toBe('#/refunds');
    expect((await bridge.execute(highlight('refund-details'))).outcome).toBe('executed');
    expect(highlightSpy).toHaveBeenCalledWith(el('refund-details'));
  });

  it('runs plain clicks without asking and matches role rules', async () => {
    const { bridge, confirm } = setup();
    const clicked = vi.fn();
    el('copy-link').addEventListener('click', clicked);
    expect((await bridge.execute(click('copy-link'))).outcome).toBe('executed');
    expect((await bridge.execute(click('tab-shipping'))).outcome).toBe('executed');
    expect(clicked).toHaveBeenCalledOnce();
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe('page bridge: refusals', () => {
  const cases: Array<[string, () => UiAction, string]> = [
    ['an element that is not allowlisted', () => fill('not-in-allowlist', 'x'), 'not_allowlisted'],
    ['an action kind the rule does not grant', () => click('refund-details'), 'kind_not_allowed'],
    ['an allowlisted id missing from the page', () => click('missing'), 'not_found'],
    ['an id that matches two elements', () => click('dupe'), 'not_unique'],
    ['a display:none element', () => click('hidden-button'), 'hidden'],
    ['an element inside [hidden]', () => click('inside-hidden'), 'hidden'],
    ['an aria-hidden element', () => click('aria-hidden'), 'hidden'],
    ['a visibility:hidden element', () => click('invisible'), 'hidden'],
    ['a disabled button', () => click('disabled-button'), 'disabled'],
    ['an aria-disabled button', () => click('aria-disabled'), 'disabled'],
    ['a field in a disabled fieldset', () => fill('locked-field', 'x'), 'disabled'],
    ['a read-only field', () => fill('refund-ref', 'R-2'), 'read_only'],
    ['a password field', () => fill('account-password', 'hunter2'), 'unsafe_field'],
    ['a payment field', () => fill('card-number', '4111111111111111'), 'unsafe_field'],
    ['an invalid email', () => fill('refund-email', 'not-an-email'), 'type_mismatch'],
    ['a number out of range', () => fill('refund-amount', '900'), 'type_mismatch'],
    ['text in a number field', () => fill('refund-amount', 'lots'), 'type_mismatch'],
    ['a malformed date', () => fill('refund-date', '03/04/2026'), 'type_mismatch'],
    ['a date before min', () => fill('refund-date', '2025-12-31'), 'type_mismatch'],
    ['a value that breaks the pattern', () => fill('refund-order-id', '1002'), 'type_mismatch'],
    ['a value over maxlength', () => fill('refund-order-id', 'A10022'), 'type_mismatch'],
    ['a select option that does not exist', () => fill('refund-reason', 'changed my mind'), 'type_mismatch'],
    ['a disabled select option', () => fill('refund-reason', 'other'), 'type_mismatch'],
    ['a checkbox value that is not boolean', () => fill('refund-updates', 'yes'), 'type_mismatch'],
    ['filling a button', () => fill('refund-submit', 'x'), 'kind_not_allowed'],
    ['a link to another origin', () => navigate('nav-external'), 'cross_origin'],
    ['a click on a link to another origin', () => click('nav-external'), 'cross_origin'],
  ];

  it.each(cases)('refuses %s', async (_name, make, reason) => {
    const { bridge, confirm } = setup();
    const action = make();
    const before = document.body.innerHTML;
    expect(await bridge.execute(action)).toMatchObject({ actionId: action.actionId, outcome: 'rejected', reason });
    expect(confirm).not.toHaveBeenCalled();
    expect(document.body.innerHTML).toBe(before);
  });

  it('refuses malformed actions', async () => {
    const { bridge } = setup();
    expect(await bridge.execute({ actionId: 'x1', kind: 'fill', targetId: 'refund-notes' })).toMatchObject({ reason: 'invalid_action' });
    expect(await bridge.execute({ actionId: 'x2', kind: 'eval', targetId: 'refund-notes' })).toMatchObject({ reason: 'invalid_action' });
    expect(await bridge.execute({ actionId: 'x3', kind: 'click', targetId: 'a"] , body' })).toMatchObject({ reason: 'invalid_action' });
  });

  it('honours the session scope from the server', async () => {
    const off = setup({ scope: () => ({ enabled: false, kinds: [] }) });
    expect(await off.bridge.execute(highlight('refund-details'))).toMatchObject({ reason: 'page_actions_disabled' });
    const narrow = setup({ scope: () => ({ enabled: true, kinds: ['highlight'] }) });
    expect(await narrow.bridge.execute(fill('refund-notes', 'x'))).toMatchObject({ reason: 'kind_not_allowed' });
  });

  it('can require a rendered box in strict geometry mode', async () => {
    const { bridge } = setup({ geometry: 'strict' });
    // jsdom renders nothing, so every element has an empty box.
    expect(await bridge.execute(highlight('refund-details'))).toMatchObject({ reason: 'hidden' });
  });
});

describe('page bridge: confirmation', () => {
  it('asks before a submit click and runs it once allowed', async () => {
    const { bridge, confirm } = setup();
    const submitted = vi.fn((event: Event) => event.preventDefault());
    el<HTMLFormElement>('refund-submit').form!.addEventListener('submit', submitted);
    const action = click('refund-submit');
    expect((await bridge.execute(action)).outcome).toBe('executed');
    expect(confirm).toHaveBeenCalledWith({ action, label: 'Submit refund' });
    expect(submitted).toHaveBeenCalledOnce();
  });

  it('does nothing when the user declines', async () => {
    const { bridge } = setup({ confirm: async () => false });
    const submitted = vi.fn((event: Event) => event.preventDefault());
    document.querySelector('form')!.addEventListener('submit', submitted);
    expect(await bridge.execute(click('refund-submit'))).toMatchObject({ outcome: 'rejected', reason: 'declined' });
    expect(await bridge.execute(click('delete-account'))).toMatchObject({ outcome: 'rejected', reason: 'declined' });
    expect(submitted).not.toHaveBeenCalled();
  });

  it('asks for elements marked as changing data and for rules with confirm', async () => {
    const { bridge, confirm } = setup({ rules: [...rules.filter((r) => r.id !== 'copy-link'), { id: 'copy-link', actions: ['click'], confirm: true }] });
    await bridge.execute(click('delete-account'));
    await bridge.execute(click('copy-link'));
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('checks again after the user answers, in case the page changed', async () => {
    const { bridge } = setup({
      confirm: async () => {
        el<HTMLButtonElement>('refund-submit').disabled = true;
        return true;
      },
    });
    expect(await bridge.execute(click('refund-submit'))).toMatchObject({ outcome: 'rejected', reason: 'disabled' });
  });
});

describe('declared targets', () => {
  it('lists allowlisted elements present once, with the kinds in scope', () => {
    const { bridge } = setup();
    const targets = bridge.declaredTargets(['fill', 'highlight']);
    const ids = targets.map((target) => target.id);
    expect(ids).toContain('refund-order-id');
    expect(ids).toContain('refund-details');
    expect(ids).not.toContain('copy-link'); // click only
    expect(ids).not.toContain('not-in-allowlist');
    expect(ids).not.toContain('account-password'); // never fillable
    expect(ids).not.toContain('card-number');
    expect(ids).toContain('locked-field'); // disabled now; checked live when used
    expect(targets.find((target) => target.id === 'refund-order-id')).toEqual({
      id: 'refund-order-id',
      label: 'Order',
      role: 'textbox',
      actions: ['fill', 'highlight'],
    });
    expect(bridge.declaredTargets().map((target) => target.id)).toContain('tab-shipping');
    expect(bridge.declaredTargets().map((target) => target.id)).toContain('hidden-button'); // a navigation may reveal it
    expect(bridge.declaredTargets().map((target) => target.id)).not.toContain('dupe');
  });

  it('labels fields by their own label text, not the options inside it', () => {
    const { bridge } = setup();
    const reason = bridge.declaredTargets().find((target) => target.id === 'refund-reason');
    expect(reason?.label).toBe('Reason');
  });

  it('derives implicit roles', () => {
    expect(roleOf(el('refund-submit'))).toBe('button');
    expect(roleOf(el('refund-amount'))).toBe('spinbutton');
    expect(roleOf(el('nav-orders'))).toBe('link');
    expect(roleOf(el('refund-reason'))).toBe('combobox');
    expect(roleOf(el('tab-shipping'))).toBe('tab');
  });
});
