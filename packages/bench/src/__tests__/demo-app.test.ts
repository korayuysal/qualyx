import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { runInNewContext } from 'node:vm';
import { BUGS, applyBugs } from '../bugs.js';
import { startDemoServer, type DemoServer } from '../server.js';

/** Bodies of the page's <script> elements: our own demo HTML, so a plain scan is enough. */
function inlineScripts(html: string): string[] {
  const lower = html.toLowerCase();
  const bodies: string[] = [];
  for (let at = lower.indexOf('<script'); at >= 0; at = lower.indexOf('<script', at + 1)) {
    const open = lower.indexOf('>', at);
    const close = lower.indexOf('</script', open);
    if (open < 0 || close < 0) break;
    bodies.push(html.slice(open + 1, close));
  }
  return bodies;
}

// Proves that each planted bug really shows up in what the server sends, and that the clean app has none of
// them. Without this, a refactor of the demo app could disarm a bug and the benchmark would score nonsense.

let server: DemoServer;

beforeAll(async () => {
  server = await startDemoServer();
});

afterAll(async () => {
  await server.close();
});

async function get(url: string): Promise<{ status: number; text: string }> {
  const res = await fetch(url);
  return { status: res.status, text: await res.text() };
}

async function text(url: string): Promise<string> {
  const res = await get(url);
  expect(res.status, url).toBe(200);
  return res.text;
}

interface CartLine {
  id: string;
  qty: number;
}

/** The parts of the served js/shop.js the checks call. */
interface Shop {
  subtotal(cart: CartLine[]): number;
  shippingFor(subtotalCents: number): number;
  formatPrice(cents: number): string;
  t(key: string): string;
  findProduct(id: string): { name: string } | undefined;
  removeFromCart(cart: CartLine[], id: string): CartLine[];
  validateCheckout(form: Record<string, string>): Record<string, string>;
  checkLogin(email: string, password: string): { ok: boolean; name?: string };
  submitContact(form: Record<string, string>): { ok: boolean };
}

/** Timers the test advances by hand, so waiting for the product list does not depend on the machine's speed. */
class ManualTimers {
  private now = 0;
  private queue: Array<{ at: number; fn: () => void }> = [];
  setTimeout = (fn: () => void, ms = 0) => {
    this.queue.push({ at: this.now + ms, fn });
    return this.queue.length;
  };
  async advance(ms: number) {
    this.now += ms;
    const due = this.queue.filter((timer) => timer.at <= this.now);
    this.queue = this.queue.filter((timer) => timer.at > this.now);
    for (const timer of due) timer.fn();
    // Let promise callbacks scheduled by the timers run.
    for (let i = 0; i < 5; i++) await Promise.resolve();
  }
}

// The served scripts are small browser ES modules. Running their source with `new Function` executes exactly the
// bytes the server sent, with browser globals passed in, and avoids Vitest's module runner and global stubs.
function evalShop(source: string, timers: ManualTimers): Shop {
  const names = [...source.matchAll(/^export (?:const|function) (\w+)/gm)].map((m) => m[1]);
  const body = source.replace(/^export /gm, '');
  return new Function('setTimeout', `'use strict';\n${body}\nreturn { ${names.join(', ')} };`)(timers.setTimeout);
}

function evalUi(source: string, shop: Shop, globals: Record<string, unknown>): void {
  const body = source.replace(/^import \{[\s\S]*?\} from '\.\/shop\.js';$/m, '');
  if (body === source) throw new Error('ui.js no longer imports from ./shop.js as expected');
  const names = Object.keys(globals);
  new Function('shop', ...names, `'use strict';\nconst { ${Object.keys(shop).join(', ')} } = shop;\n${body}`)(
    shop,
    ...names.map((name) => globals[name]),
  );
}

async function importShop(base: string): Promise<Shop> {
  return evalShop(await text(`${base}js/shop.js`), new ManualTimers());
}

class FakeElement {
  textContent = '';
  innerHTML = '';
  value = '';
  disabled = false;
  listeners: Record<string, Array<(event: unknown) => void>> = {};
  addEventListener(type: string, listener: (event: unknown) => void) {
    (this.listeners[type] ??= []).push(listener);
  }
  click() {
    for (const listener of this.listeners.click ?? []) listener({ preventDefault() {}, target: this });
  }
  querySelectorAll() {
    return [];
  }
}

/** Runs the served ui.js for one page against a minimal fake DOM. */
async function runPage(
  base: string,
  page: string,
  opts: { search?: string; storage?: Record<string, unknown>; waitMs?: number } = {},
) {
  const timers = new ManualTimers();
  const shop = evalShop(await text(`${base}js/shop.js`), timers);
  const ui = await text(`${base}js/ui.js`);
  const elements = new Map<string, FakeElement>();
  const el = (selector: string) => {
    if (!elements.has(selector)) elements.set(selector, new FakeElement());
    return elements.get(selector)!;
  };
  const prefix = `shop:${new URL(base).pathname}:`;
  const storage = new Map<string, string>(
    Object.entries(opts.storage ?? {}).map(([k, v]) => [`${prefix}${k}`, JSON.stringify(v)]),
  );
  evalUi(ui, shop, {
    document: { body: { dataset: { page } }, title: '', querySelector: el, querySelectorAll: () => [] },
    location: { pathname: `${new URL(base).pathname}${page}.html`, search: opts.search ?? '', href: '' },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, String(v)),
      removeItem: (k: string) => storage.delete(k),
    },
  });
  await timers.advance(opts.waitMs ?? 0);
  return { el, cart: (): CartLine[] => JSON.parse(storage.get(`${prefix}cart`) ?? '[]') };
}


const validCheckout = {
  name: 'Jane Doe',
  email: 'jane.doe@example.com',
  address: '1 Harbour Road',
  city: 'Portland',
  zip: '97201',
  card: '4242 4242 4242 4242',
};

/** For each bug: does its symptom show in the app served at `base`? */
const SYMPTOMS: Record<string, (base: string) => Promise<boolean>> = {
  async 'cart-total-wrong'(base) {
    const shop = await importShop(base);
    return shop.subtotal([{ id: 'trail-mug', qty: 2 }]) !== 3600;
  },
  async 'add-to-cart-dead'(base) {
    const page = await runPage(base, 'product', { search: '?id=trail-mug' });
    page.el('#add-to-cart').click();
    return page.cart().length === 0 && page.el('#add-status').textContent === '';
  },
  async 'confirmation-no-order-number'(base) {
    const order = { number: 'HP-123456', email: 'jane.doe@example.com', total: 8900 };
    const page = await runPage(base, 'confirmation', { storage: { lastOrder: order } });
    return !page.el('#order-number').textContent.includes('HP-123456');
  },
  async 'console-error'(base) {
    const html = await text(`${base}index.html`);
    const inline = inlineScripts(html);
    return inline.some((code) => {
      try {
        runInNewContext(code, { window: {} });
        return false;
      } catch {
        return true;
      }
    });
  },
  async 'checkout-accepts-invalid-email'(base) {
    const shop = await importShop(base);
    return !('email' in shop.validateCheckout({ ...validCheckout, email: 'jane.doe' }));
  },
  async 'nav-dead-link'(base) {
    const html = await text(`${base}index.html`);
    const nav = /<nav[\s\S]*?<\/nav>/.exec(html)?.[0] ?? '';
    const contact = /<a href="([^"]+)">Contact<\/a>/.exec(nav)?.[1];
    if (!contact) return true;
    return (await get(`${base}${contact}`)).status === 404;
  },
  async 'price-format'(base) {
    const shop = await importShop(base);
    return shop.formatPrice(1800) !== '$18.00' || shop.formatPrice(2450) !== '$24.50';
  },
  async 'mobile-pay-hidden'(base) {
    const css = await text(`${base}css/styles.css`);
    const mobile = css.slice(css.indexOf('@media (max-width: 640px)'));
    return /\.checkout-actions\s*\{[^}]*left:\s*100vw/.test(mobile) && /\.page\s*\{[^}]*overflow-x:\s*clip/.test(css);
  },
  async 'login-any-password'(base) {
    const shop = await importShop(base);
    return shop.checkLogin('demo@shop.test', 'not-my-password').ok === true;
  },
  async 'infinite-spinner'(base) {
    // The list normally loads after 400 ms; give it a minute of fake time.
    const page = await runPage(base, 'products', { waitMs: 60_000 });
    return page.el('#product-list').innerHTML === '';
  },
  async 'translation-key'(base) {
    const shop = await importShop(base);
    return shop.t('cart.checkout_cta') !== 'Proceed to checkout';
  },
  async 'remove-item-broken'(base) {
    const shop = await importShop(base);
    const cart = shop.removeFromCart([{ id: 'canvas-tote', qty: 1 }, { id: 'enamel-pins', qty: 1 }], 'enamel-pins');
    return cart.some((line) => line.id === 'enamel-pins');
  },
  async 'contact-error'(base) {
    const shop = await importShop(base);
    const result = shop.submitContact({ name: 'Jane Doe', email: 'jane.doe@example.com', message: 'Where is my order?' });
    return result.ok !== true;
  },
  async 'shipping-wrong'(base) {
    const shop = await importShop(base);
    return shop.shippingFor(8900) !== 0;
  },
  async 'product-link-offbyone'(base) {
    const shop = await importShop(base);
    const page = await runPage(base, 'products', { waitMs: 1000 });
    const cards = [...page.el('#product-list').innerHTML.matchAll(/href="product\.html\?id=([^"]+)">([^<]+)</g)];
    return cards.length === 0 || cards.some(([, id, name]) => shop.findProduct(id)?.name !== name);
  },
};

describe('demo shop', () => {
  it('has a symptom check for every planted bug', () => {
    expect(Object.keys(SYMPTOMS).sort()).toEqual(BUGS.map((bug) => bug.id).sort());
    expect(BUGS.length).toBeGreaterThanOrEqual(15);
  });

  it.each(BUGS.map((bug) => bug.id))(
    'shows bug %s only when it is switched on',
    async (id) => {
      expect(await SYMPTOMS[id](server.variantUrl([id])), 'symptom with the bug on').toBe(true);
      expect(await SYMPTOMS[id](server.variantUrl([])), 'symptom on a clean variant').toBe(false);
      expect(await SYMPTOMS[id](server.url), 'symptom on the clean app').toBe(false);
    },
  );

  it('keeps each bug to its own variant', async () => {
    const buggy = server.variantUrl(['price-format']);
    const other = server.variantUrl(['login-any-password']);
    expect(await SYMPTOMS['price-format'](buggy)).toBe(true);
    expect(await SYMPTOMS['price-format'](other)).toBe(false);
    expect(await SYMPTOMS['login-any-password'](other)).toBe(true);
  });

  it('works end to end on the clean app: add to cart, then the cart page lists the item', async () => {
    const shop = await importShop(server.url);
    const product = await runPage(server.url, 'product', { search: '?id=wool-beanie' });
    product.el('#qty').value = '2';
    product.el('#add-to-cart').click();
    expect(product.cart()).toEqual([{ id: 'wool-beanie', qty: 2 }]);
    expect(product.el('#add-status').textContent).toContain('Added to cart');

    expect(shop.subtotal(product.cart())).toBe(5998);
    expect(shop.shippingFor(5998)).toBe(0);
    expect(shop.checkLogin('demo@shop.test', 'harbor-lights-42')).toEqual({ ok: true, name: 'Alex' });
    expect(shop.validateCheckout(validCheckout)).toEqual({});
  });

  it('serves every page and a 404 for unknown paths and variants', async () => {
    for (const page of ['', 'products.html', 'product.html', 'cart.html', 'checkout.html', 'confirmation.html', 'login.html', 'account.html', 'contact.html']) {
      expect((await get(`${server.url}${page}`)).status, page).toBe(200);
    }
    expect((await get(`${server.url}nope.html`)).status).toBe(404);
    expect((await get(`${server.url}v/0123456789ab/index.html`)).status).toBe(404);
    expect((await get(`${server.url}../package.json`)).status).toBe(404);
    expect((await get(`${server.url}%2e%2e/package.json`)).status).toBe(404);
  });

  it('does not reveal the bug in the variant URL', () => {
    const url = server.variantUrl(['cart-total-wrong']);
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v\/[0-9a-f]{12}\/$/);
    expect(url).not.toContain('cart');
  });

  it('refuses unknown bugs and patches that no longer match the app', () => {
    expect(() => server.variantUrl(['no-such-bug'])).toThrow('Unknown bug: no-such-bug');
    expect(() => applyBugs(new Map([['js/shop.js', 'changed']]), ['price-format'])).toThrow('does not match the app');
  });
});
