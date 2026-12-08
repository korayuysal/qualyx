// Shop logic. No DOM access here, so the benchmark tests can import the served file in Node.
// Prices are in cents.

export const PRODUCTS = [
  {
    id: 'trail-mug',
    name: 'Trail Mug',
    price: 1800,
    featured: true,
    description: 'Enamel camping mug, 350 ml. Survives campfires and dishwashers.',
  },
  {
    id: 'canvas-tote',
    name: 'Canvas Tote',
    price: 2450,
    featured: false,
    description: 'Heavy cotton tote bag with an inside pocket for keys.',
  },
  {
    id: 'wool-beanie',
    name: 'Wool Beanie',
    price: 2999,
    featured: true,
    description: 'Merino wool beanie, one size, knitted in Portugal.',
  },
  {
    id: 'field-notebook',
    name: 'Field Notebook',
    price: 1250,
    featured: false,
    description: 'Water-resistant notebook, 80 dotted pages.',
  },
  {
    id: 'enamel-pins',
    name: 'Enamel Pin Set',
    price: 900,
    featured: false,
    description: 'Three pins: a pine, a wave and a lighthouse.',
  },
  {
    id: 'rain-jacket',
    name: 'Packable Rain Jacket',
    price: 8900,
    featured: true,
    description: 'Light waterproof jacket that packs into its own pocket.',
  },
];

export const FREE_SHIPPING_THRESHOLD = 5000;
export const SHIPPING_FEE = 495;

export const DEMO_ACCOUNT = { email: 'demo@shop.test', password: 'harbor-lights-42', name: 'Alex' };

export const MESSAGES = {
  'product.add': 'Add to cart',
  'product.added': 'Added to cart',
  'cart.empty': 'Your cart is empty.',
  'cart.remove': 'Remove',
  'cart.checkout_cta': 'Proceed to checkout',
  'checkout.pay': 'Pay',
};

export function t(key) {
  return MESSAGES[key] ?? key;
}

export function formatPrice(cents) {
  return '$' + (cents / 100).toFixed(2);
}

export function findProduct(id) {
  return PRODUCTS.find((product) => product.id === id);
}

// Stands in for an API call.
export function loadProducts() {
  return new Promise((resolve) => {
    setTimeout(() => resolve(PRODUCTS), 400);
  });
}

export function addToCart(cart, id, qty = 1) {
  if (cart.some((line) => line.id === id)) {
    return cart.map((line) => (line.id === id ? { ...line, qty: line.qty + qty } : line));
  }
  return [...cart, { id, qty }];
}

export function removeFromCart(cart, id) {
  return cart.filter((line) => line.id !== id);
}

export function cartLines(cart) {
  return cart
    .map((line) => ({ ...line, product: findProduct(line.id) }))
    .filter((line) => line.product);
}

export function cartCount(cart) {
  return cart.reduce((count, line) => count + line.qty, 0);
}

export function lineTotal(line) {
  return line.product.price * line.qty;
}

export function subtotal(cart) {
  return cartLines(cart).reduce((sum, line) => sum + line.product.price * line.qty, 0);
}

export function shippingFor(subtotalCents) {
  return subtotalCents >= FREE_SHIPPING_THRESHOLD ? 0 : SHIPPING_FEE;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isValidEmail(value) {
  return EMAIL_RE.test(String(value).trim());
}

export function validateCheckout(form) {
  const errors = {};
  if (!form.name.trim()) errors.name = 'Enter your full name.';
  if (!isValidEmail(form.email)) errors.email = 'Enter a valid email address.';
  if (!form.address.trim()) errors.address = 'Enter your street address.';
  if (!form.city.trim()) errors.city = 'Enter your city.';
  if (!/^\d{4,6}$/.test(form.zip.trim())) errors.zip = 'Enter a valid postal code.';
  if (!/^\d{16}$/.test(form.card.replace(/\s/g, ''))) errors.card = 'Enter a 16-digit card number.';
  return errors;
}

export function createOrder(cart, form) {
  const sub = subtotal(cart);
  const shipping = shippingFor(sub);
  return {
    number: 'HP-' + String(Math.floor(100000 + Math.random() * 900000)),
    email: form.email.trim(),
    name: form.name.trim(),
    items: cartLines(cart).map((line) => ({ name: line.product.name, qty: line.qty, total: lineTotal(line) })),
    subtotal: sub,
    shipping,
    total: sub + shipping,
  };
}

export function checkLogin(email, password) {
  if (String(email).trim().toLowerCase() !== DEMO_ACCOUNT.email) {
    return { ok: false, error: 'No account found with that email.' };
  }
  if (password !== DEMO_ACCOUNT.password) {
    return { ok: false, error: 'Incorrect password. Please try again.' };
  }
  return { ok: true, name: DEMO_ACCOUNT.name };
}

export function submitContact(form) {
  const errors = {};
  if (!form.name.trim()) errors.name = 'Enter your name.';
  if (!isValidEmail(form.email)) errors.email = 'Enter a valid email address.';
  if (form.message.trim().length < 10) errors.message = 'Write at least 10 characters.';
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, ticket: 'T-' + String(Math.floor(1000 + Math.random() * 9000)) };
}
