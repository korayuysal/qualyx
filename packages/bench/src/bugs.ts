/**
 * Planted bugs. The clean demo app has no trace of them: the server applies a bug's patches to the files it
 * serves, so an agent reading the page source cannot spot a feature flag.
 */

export interface BugPatch {
  /** File path relative to the app folder, or '*.html' for every page. */
  file: string;
  find: string;
  replace: string;
}

export interface Bug {
  id: string;
  title: string;
  kind: 'logic' | 'ui' | 'content' | 'layout' | 'console' | 'navigation';
  /** How hard it is for a careful human tester to notice. */
  subtlety: 'obvious' | 'moderate' | 'subtle';
  symptom: string;
  patches: BugPatch[];
}

export const BUGS: Bug[] = [
  {
    id: 'cart-total-wrong',
    title: 'Cart subtotal ignores quantities',
    kind: 'logic',
    subtlety: 'moderate',
    symptom: 'With 2 of an item in the cart, the line total is right but the subtotal counts it once.',
    patches: [
      {
        file: 'js/shop.js',
        find: 'reduce((sum, line) => sum + line.product.price * line.qty, 0)',
        replace: 'reduce((sum, line) => sum + line.product.price, 0)',
      },
    ],
  },
  {
    id: 'add-to-cart-dead',
    title: 'Add to cart button does nothing',
    kind: 'ui',
    subtlety: 'obvious',
    symptom: 'Clicking "Add to cart" shows no message and the cart stays empty.',
    patches: [
      {
        file: 'js/ui.js',
        find: "$('#add-to-cart').addEventListener('click', onAddToCart);",
        replace: "$('#add-to-cart').addEventListener('submit', onAddToCart);",
      },
    ],
  },
  {
    id: 'confirmation-no-order-number',
    title: 'Confirmation page has no order number',
    kind: 'content',
    subtlety: 'moderate',
    symptom: 'After paying, "Order number:" is followed by nothing.',
    patches: [
      {
        file: 'js/ui.js',
        find: "$('#order-number').textContent = order.number;",
        replace: "$('#order-number').textContent = order.id ?? '';",
      },
    ],
  },
  {
    id: 'console-error',
    title: 'JavaScript error on the home page',
    kind: 'console',
    subtlety: 'subtle',
    symptom: 'The home page looks fine but logs "TypeError: Cannot read properties of undefined" in the console.',
    patches: [
      {
        file: 'index.html',
        find: '  <script type="module" src="js/ui.js"></script>',
        replace:
          '  <script type="module" src="js/ui.js"></script>\n' +
          "  <script>window.shopAnalytics.track('home_view');</script>",
      },
    ],
  },
  {
    id: 'checkout-accepts-invalid-email',
    title: 'Checkout accepts an invalid email address',
    kind: 'logic',
    subtlety: 'moderate',
    symptom: 'Paying with the email "jane.doe" goes through to the confirmation page.',
    patches: [
      {
        file: 'js/shop.js',
        find: "if (!isValidEmail(form.email)) errors.email = 'Enter a valid email address.';\n  if (!form.address",
        replace: "if (!form.email.trim()) errors.email = 'Enter a valid email address.';\n  if (!form.address",
      },
    ],
  },
  {
    id: 'nav-dead-link',
    title: 'Contact link in the navigation is dead',
    kind: 'navigation',
    subtlety: 'obvious',
    symptom: 'The "Contact" menu link leads to a "Page not found" error.',
    patches: [
      { file: '*.html', find: '<a href="contact.html">Contact</a>', replace: '<a href="contact-us.html">Contact</a>' },
    ],
  },
  {
    id: 'price-format',
    title: 'Prices lose their trailing zeros',
    kind: 'content',
    subtlety: 'subtle',
    symptom: 'Prices show as "$18" and "$24.5" instead of "$18.00" and "$24.50".',
    patches: [{ file: 'js/shop.js', find: "'$' + (cents / 100).toFixed(2)", replace: "'$' + String(cents / 100)" }],
  },
  {
    id: 'mobile-pay-hidden',
    title: 'Pay button is pushed off-screen on phones',
    kind: 'layout',
    subtlety: 'subtle',
    symptom: 'At 375 px wide the checkout form has no visible Pay button; it overflows and is clipped.',
    patches: [
      {
        file: 'css/styles.css',
        find: '@media (max-width: 640px) {\n  .checkout-layout {\n    grid-template-columns: 1fr;\n  }\n',
        replace:
          '@media (max-width: 640px) {\n  .checkout-layout {\n    grid-template-columns: 1fr;\n  }\n\n' +
          '  .checkout-actions {\n    position: relative;\n    left: 100vw;\n  }\n',
      },
    ],
  },
  {
    id: 'login-any-password',
    title: 'Login succeeds with a wrong password',
    kind: 'logic',
    subtlety: 'moderate',
    symptom: 'Logging in as demo@shop.test with any non-empty password opens the account page.',
    patches: [{ file: 'js/shop.js', find: 'if (password !== DEMO_ACCOUNT.password)', replace: 'if (!password)' }],
  },
  {
    id: 'infinite-spinner',
    title: 'Product list never finishes loading',
    kind: 'ui',
    subtlety: 'obvious',
    symptom: 'The Shop page shows "Loading products…" forever.',
    patches: [
      {
        file: 'js/shop.js',
        find: 'setTimeout(() => resolve(PRODUCTS), 400);',
        replace: 'setTimeout(() => PRODUCTS, 400);',
      },
    ],
  },
  {
    id: 'translation-key',
    title: 'Translation key shown instead of button text',
    kind: 'content',
    subtlety: 'moderate',
    symptom: 'The cart button reads "cart.checkout_cta" instead of "Proceed to checkout".',
    patches: [
      {
        file: 'js/shop.js',
        find: "'cart.checkout_cta': 'Proceed to checkout',",
        replace: "'cart.checkout': 'Proceed to checkout',",
      },
    ],
  },
  {
    id: 'remove-item-broken',
    title: 'Removing an item from the cart does nothing',
    kind: 'logic',
    subtlety: 'moderate',
    symptom: 'Clicking "Remove" re-renders the cart with the item still in it.',
    patches: [
      {
        file: 'js/shop.js',
        find: 'return cart.filter((line) => line.id !== id);',
        replace: 'return cart.filter((line) => line.id !== line);',
      },
    ],
  },
  {
    id: 'contact-error',
    title: 'Contact form always fails',
    kind: 'logic',
    subtlety: 'obvious',
    symptom: 'A valid contact message shows "Sorry, something went wrong. Please try again later."',
    patches: [
      {
        file: 'js/shop.js',
        find: "return { ok: true, ticket: 'T-' + String(Math.floor(1000 + Math.random() * 9000)) };",
        replace: "return { ok: false, errors: { form: 'Sorry, something went wrong. Please try again later.' } };",
      },
    ],
  },
  {
    id: 'shipping-wrong',
    title: 'Free shipping not applied over $50',
    kind: 'logic',
    subtlety: 'subtle',
    symptom: 'An $89.00 order is charged $4.95 shipping although the banner promises free shipping over $50.',
    patches: [
      {
        file: 'js/shop.js',
        find: 'return subtotalCents >= FREE_SHIPPING_THRESHOLD ? 0 : SHIPPING_FEE;',
        replace: 'return subtotalCents >= FREE_SHIPPING_THRESHOLD * 2 ? 0 : SHIPPING_FEE;',
      },
    ],
  },
  {
    id: 'product-link-offbyone',
    title: 'Product list links open the wrong product',
    kind: 'navigation',
    subtlety: 'moderate',
    symptom: 'Clicking "Trail Mug" on the Shop page opens the Canvas Tote page.',
    patches: [
      {
        file: 'js/ui.js',
        find: 'list.map((p, i) => productCard(p, `product.html?id=${p.id}`))',
        replace: 'list.map((p, i) => productCard(p, `product.html?id=${list[(i + 1) % list.length].id}`))',
      },
    ],
  },
];

const BUGS_BY_ID = new Map(BUGS.map((bug) => [bug.id, bug]));

export function getBug(id: string): Bug | undefined {
  return BUGS_BY_ID.get(id);
}

function patchTargets(files: Map<string, string>, file: string): string[] {
  if (file === '*.html') return [...files.keys()].filter((path) => path.endsWith('.html'));
  return files.has(file) ? [file] : [];
}

/**
 * Returns a copy of the app files with the given bugs applied. Throws when a bug is unknown or a patch no longer
 * matches the app, so a refactor of the demo app cannot silently disarm a bug.
 */
export function applyBugs(files: Map<string, string>, bugIds: readonly string[]): Map<string, string> {
  const patched = new Map(files);
  for (const id of bugIds) {
    const bug = getBug(id);
    if (!bug) throw new Error(`Unknown bug: ${id}`);
    for (const patch of bug.patches) {
      let applied = false;
      for (const path of patchTargets(patched, patch.file)) {
        const source = patched.get(path) ?? '';
        if (!source.includes(patch.find)) continue;
        patched.set(path, source.split(patch.find).join(patch.replace));
        applied = true;
      }
      if (!applied) throw new Error(`Bug ${id}: patch for ${patch.file} does not match the app`);
    }
  }
  return patched;
}
