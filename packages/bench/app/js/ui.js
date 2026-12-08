import {
  PRODUCTS,
  FREE_SHIPPING_THRESHOLD,
  t,
  formatPrice,
  findProduct,
  loadProducts,
  addToCart,
  removeFromCart,
  cartLines,
  cartCount,
  lineTotal,
  subtotal,
  shippingFor,
  validateCheckout,
  createOrder,
  checkLogin,
  submitContact,
} from './shop.js';

const $ = (selector) => document.querySelector(selector);

// Each benchmark variant lives under its own path prefix on one origin, so keep their storage apart.
const BASE = location.pathname.slice(0, location.pathname.lastIndexOf('/') + 1);
const key = (name) => `shop:${BASE}:${name}`;

function read(name, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key(name))) ?? fallback;
  } catch {
    return fallback;
  }
}

function write(name, value) {
  localStorage.setItem(key(name), JSON.stringify(value));
}

const readCart = () => read('cart', []);

function saveCart(cart) {
  write('cart', cart);
  renderCartCount(cart);
}

function renderCartCount(cart) {
  const badge = $('#cart-count');
  if (badge) badge.textContent = String(cartCount(cart));
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function productCard(product, href) {
  return `
    <article class="card">
      <div class="thumb" aria-hidden="true">${escapeHtml(product.name.charAt(0))}</div>
      <h3><a href="${href}">${escapeHtml(product.name)}</a></h3>
      <p class="price">${formatPrice(product.price)}</p>
    </article>`;
}

function showErrors(form, errors) {
  form.querySelectorAll('.field-error').forEach((el) => {
    el.textContent = errors[el.dataset.for] ?? '';
  });
}

function formValues(form) {
  return Object.fromEntries(new FormData(form).entries());
}

const pages = {
  home() {
    const featured = PRODUCTS.filter((p) => p.featured);
    $('#featured').innerHTML = featured.map((p) => productCard(p, `product.html?id=${p.id}`)).join('');
    $('#shipping-banner').textContent = `Free shipping on orders over ${formatPrice(FREE_SHIPPING_THRESHOLD)}`;
  },

  products() {
    loadProducts().then((list) => {
      $('#product-list').innerHTML = list.map((p, i) => productCard(p, `product.html?id=${p.id}`)).join('');
    });
  },

  product() {
    const id = new URLSearchParams(location.search).get('id');
    const product = findProduct(id);
    if (!product) {
      $('#product-detail').innerHTML = '<p>Product not found.</p>';
      return;
    }
    document.title = `${product.name} | Harbor & Pine`;
    $('#product-detail').innerHTML = `
      <div class="thumb large" aria-hidden="true">${escapeHtml(product.name.charAt(0))}</div>
      <div>
        <h1>${escapeHtml(product.name)}</h1>
        <p class="price">${formatPrice(product.price)}</p>
        <p>${escapeHtml(product.description)}</p>
        <label>Quantity <input id="qty" type="number" min="1" max="10" value="1"></label>
        <button id="add-to-cart" class="button">${t('product.add')}</button>
        <p id="add-status" role="status"></p>
      </div>`;
    const onAddToCart = () => {
      const qty = Math.max(1, Math.min(10, Number($('#qty').value) || 1));
      saveCart(addToCart(readCart(), product.id, qty));
      $('#add-status').textContent = `${t('product.added')}: ${qty} × ${product.name}`;
    };
    $('#add-to-cart').addEventListener('click', onAddToCart);
  },

  cart() {
    const render = () => {
      const cart = readCart();
      const lines = cartLines(cart);
      if (!lines.length) {
        $('#cart').innerHTML = `<p>${t('cart.empty')} <a href="products.html">Browse products</a></p>`;
        return;
      }
      const rows = lines
        .map(
          (line) => `
          <tr>
            <td>${escapeHtml(line.product.name)}</td>
            <td>${formatPrice(line.product.price)}</td>
            <td>${line.qty}</td>
            <td>${formatPrice(lineTotal(line))}</td>
            <td><button class="link remove" data-id="${line.id}">${t('cart.remove')}</button></td>
          </tr>`,
        )
        .join('');
      $('#cart').innerHTML = `
        <table>
          <thead><tr><th>Product</th><th>Price</th><th>Qty</th><th>Total</th><th></th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
        <p class="subtotal">Subtotal: <strong id="cart-subtotal">${formatPrice(subtotal(cart))}</strong></p>
        <a class="button" href="checkout.html">${t('cart.checkout_cta')}</a>`;
      document.querySelectorAll('.remove').forEach((button) => {
        button.addEventListener('click', () => {
          saveCart(removeFromCart(readCart(), button.dataset.id));
          render();
        });
      });
    };
    render();
  },

  checkout() {
    const cart = readCart();
    const sub = subtotal(cart);
    const shipping = shippingFor(sub);
    $('#summary').innerHTML = `
      ${cartLines(cart)
        .map((line) => `<p>${line.qty} × ${escapeHtml(line.product.name)} <span>${formatPrice(lineTotal(line))}</span></p>`)
        .join('')}
      <p>Subtotal <span>${formatPrice(sub)}</span></p>
      <p>Shipping <span id="shipping">${shipping === 0 ? 'Free' : formatPrice(shipping)}</span></p>
      <p class="total">Total <span id="order-total">${formatPrice(sub + shipping)}</span></p>`;
    $('#pay').textContent = `${t('checkout.pay')} ${formatPrice(sub + shipping)}`;
    if (!cart.length) $('#pay').disabled = true;

    $('#checkout-form').addEventListener('submit', (event) => {
      event.preventDefault();
      const form = formValues(event.target);
      const errors = validateCheckout(form);
      showErrors(event.target, errors);
      if (Object.keys(errors).length) return;
      write('lastOrder', createOrder(readCart(), form));
      saveCart([]);
      location.href = 'confirmation.html';
    });
  },

  confirmation() {
    const order = read('lastOrder', null);
    if (!order) {
      $('#confirmation').innerHTML = '<p>No recent order found.</p>';
      return;
    }
    $('#order-number').textContent = order.number;
    $('#order-email').textContent = order.email;
    $('#order-total').textContent = formatPrice(order.total);
  },

  login() {
    $('#login-form').addEventListener('submit', (event) => {
      event.preventDefault();
      const { email, password } = formValues(event.target);
      const result = checkLogin(email, password);
      if (!result.ok) {
        $('#login-error').textContent = result.error;
        return;
      }
      write('user', { name: result.name, email });
      location.href = 'account.html';
    });
  },

  account() {
    const user = read('user', null);
    if (!user) {
      $('#account').innerHTML = '<p>You are not logged in. <a href="login.html">Log in</a></p>';
      return;
    }
    $('#account').innerHTML = `
      <h1>Welcome back, ${escapeHtml(user.name)}</h1>
      <p>Signed in as ${escapeHtml(user.email)}.</p>
      <button id="logout" class="button secondary">Log out</button>`;
    $('#logout').addEventListener('click', () => {
      localStorage.removeItem(key('user'));
      location.href = 'index.html';
    });
  },

  contact() {
    $('#contact-form').addEventListener('submit', (event) => {
      event.preventDefault();
      const result = submitContact(formValues(event.target));
      showErrors(event.target, result.errors ?? {});
      if (!result.ok) {
        $('#contact-status').textContent = result.errors.form ?? '';
        return;
      }
      event.target.hidden = true;
      $('#contact-status').textContent = `Thanks, we got your message. Your ticket number is ${result.ticket}.`;
    });
  },
};

renderCartCount(readCart());
pages[document.body.dataset.page]?.();
