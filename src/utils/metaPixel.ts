import { Product, CartItem } from '../types';

export const META_PIXEL_ID = '1673821194148278';

declare global {
  interface Window {
    fbq?: (...args: any[]) => void;
    _fbq?: any;
    __meta_pixel_initialized?: boolean;
  }
}

/**
 * Ensures Meta Pixel is initialized safely and idempotently (only once).
 */
export const initMetaPixel = (): void => {
  if (typeof window === 'undefined') return;

  if (typeof window.fbq === 'function') {
    window.__meta_pixel_initialized = true;
    return;
  }

  if (window.__meta_pixel_initialized) {
    return;
  }

  /* Official Meta Pixel Base Code Fallback */
  (function (f: any, b: any, e: string, v: string, n?: any, t?: any, s?: any) {
    if (f.fbq) return;
    n = f.fbq = function () {
      n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments);
    };
    if (!f._fbq) f._fbq = n;
    n.push = n;
    n.loaded = true;
    n.version = '2.0';
    n.queue = [];
    t = b.createElement(e);
    t.async = true;
    t.src = v;
    s = b.getElementsByTagName(e)[0];
    if (s && s.parentNode) {
      s.parentNode.insertBefore(t, s);
    } else {
      b.head.appendChild(t);
    }
  })(window, document, 'script', 'https://connect.facebook.net/en_US/fbevents.js');

  window.fbq?.('init', META_PIXEL_ID);
  window.fbq?.('track', 'PageView');
  window.__meta_pixel_initialized = true;
};

/**
 * Track PageView event on SPA view transitions
 */
export const trackMetaPageView = (): void => {
  if (typeof window === 'undefined') return;
  try {
    if (typeof window.fbq === 'function') {
      window.fbq('track', 'PageView');
    }
  } catch (err) {
    console.debug('Meta Pixel PageView error:', err);
  }
};

/**
 * Track ViewContent event when a user views a product
 */
export const trackMetaViewContent = (
  product: Product,
  quantity = 1,
  currency = 'EGP'
): void => {
  if (typeof window === 'undefined' || !product) return;
  try {
    if (typeof window.fbq === 'function') {
      window.fbq('track', 'ViewContent', {
        content_ids: [String(product.id)],
        content_name: product.name,
        content_category: product.category || 'Apparel',
        content_type: 'product',
        value: Number(product.price) * quantity,
        currency,
      });
    }
  } catch (err) {
    console.debug('Meta Pixel ViewContent error:', err);
  }
};

/**
 * Track AddToCart event when a user adds an item to the cart
 */
export const trackMetaAddToCart = (
  product: Product,
  quantity = 1,
  _color?: string,
  _size?: string,
  currency = 'EGP'
): void => {
  if (typeof window === 'undefined' || !product) return;
  try {
    if (typeof window.fbq === 'function') {
      window.fbq('track', 'AddToCart', {
        content_ids: [String(product.id)],
        content_name: product.name,
        content_type: 'product',
        contents: [
          {
            id: String(product.id),
            quantity,
            item_price: Number(product.price),
          },
        ],
        value: Number(product.price) * quantity,
        currency,
        num_items: quantity,
      });
    }
  } catch (err) {
    console.debug('Meta Pixel AddToCart error:', err);
  }
};

/**
 * Track InitiateCheckout event when a user enters the checkout screen
 */
export const trackMetaInitiateCheckout = (
  cartItems: CartItem[],
  total: number,
  currency = 'EGP'
): void => {
  if (typeof window === 'undefined' || !cartItems || cartItems.length === 0) return;
  try {
    if (typeof window.fbq === 'function') {
      const contentIds = cartItems.map((item) => String(item.product.id));
      const contents = cartItems.map((item) => ({
        id: String(item.product.id),
        quantity: item.quantity,
        item_price: Number(item.product.price),
      }));
      const numItems = cartItems.reduce((sum, item) => sum + item.quantity, 0);

      window.fbq('track', 'InitiateCheckout', {
        content_ids: contentIds,
        contents,
        content_type: 'product',
        value: Number(total),
        currency,
        num_items: numItems,
      });
    }
  } catch (err) {
    console.debug('Meta Pixel InitiateCheckout error:', err);
  }
};

/**
 * Track Purchase event when a user completes an order
 */
export const trackMetaPurchase = (orderData: {
  orderNumber?: string;
  items: Array<{
    productId: string | number;
    title: string;
    price: number;
    quantity: number;
  }>;
  total: number;
  currency?: string;
}): void => {
  if (typeof window === 'undefined' || !orderData) return;
  try {
    if (typeof window.fbq === 'function') {
      const currency = orderData.currency || 'EGP';
      const contentIds = orderData.items.map((i) => String(i.productId));
      const contents = orderData.items.map((i) => ({
        id: String(i.productId),
        quantity: i.quantity,
        item_price: Number(i.price),
      }));
      const numItems = orderData.items.reduce((sum, i) => sum + i.quantity, 0);

      window.fbq('track', 'Purchase', {
        content_ids: contentIds,
        contents,
        content_type: 'product',
        value: Number(orderData.total),
        currency,
        num_items: numItems,
        ...(orderData.orderNumber ? { order_id: orderData.orderNumber } : {}),
      });
    }
  } catch (err) {
    console.debug('Meta Pixel Purchase error:', err);
  }
};
