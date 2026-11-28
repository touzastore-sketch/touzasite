import { CartItem } from '../types';

export const OFFICIAL_TOUZA_WHATSAPP = '201070606272';
export const OFFICIAL_TOUZA_WHATSAPP_DISPLAY = '01070606272';

export interface WhatsAppOrderDetails {
  orderNumber: string;
  customerName: string;
  customerPhone: string;
  governorate?: string;
  address: string;
  apartment?: string;
  notes?: string;
  items: Array<{
    title: string;
    selectedColor?: string;
    selectedSize?: string;
    quantity: number;
    price: number;
  }>;
  subtotal: number;
  discountAmount?: number;
  promoCode?: string;
  shippingFee: number;
  total: number;
  paymentMethod: string;
}

/**
 * Converts Arabic-Indic (٠-٩) and Persian (۰-۹) digits to standard ASCII 0-9.
 */
const toAsciiDigits = (input: string): string =>
  input
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));

/**
 * Bulletproof normalizer for Egyptian & international WhatsApp numbers.
 * Strips URLs, '+', spaces, dashes, leading '00', accidental '2001...', and handles Arabic numerals.
 * Always returns pure international digits without '+' (e.g. '201070606272') required by wa.me.
 */
export const formatWhatsAppNumber = (rawNumber?: string): string => {
  if (!rawNumber || !rawNumber.trim()) {
    return OFFICIAL_TOUZA_WHATSAPP;
  }

  let digits = toAsciiDigits(rawNumber).replace(/[^0-9]/g, '');
  if (!digits) {
    return OFFICIAL_TOUZA_WHATSAPP;
  }

  // Strip international 00 prefix (e.g. 00201070606272 -> 201070606272)
  digits = digits.replace(/^00+/, '');

  // Fix accidental extra zero after Egypt country code (e.g. 2001070606272 -> 201070606272)
  if (/^2001[0-25]\d{8}$/.test(digits)) {
    digits = '20' + digits.slice(3);
  }

  // Standard 11-digit Egyptian mobile number (e.g. 01070606272 -> 201070606272)
  if (/^01[0-25]\d{8}$/.test(digits)) {
    return '2' + digits;
  }

  // 10-digit Egyptian mobile number missing leading 0 (e.g. 1070606272 -> 201070606272)
  if (/^1[0-25]\d{8}$/.test(digits)) {
    return '20' + digits;
  }

  // Valid 12-digit Egyptian international number (201XXXXXXXXX)
  if (/^201[0-25]\d{8}$/.test(digits)) {
    return digits;
  }

  // Other valid international numbers (10-15 digits)
  if (digits.length >= 10 && digits.length <= 15) {
    return digits.startsWith('0') ? '2' + digits : digits;
  }

  return OFFICIAL_TOUZA_WHATSAPP;
};

/**
 * Builds the official universal wa.me deep-link (no '+' sign, clean UTF-8 encoding)
 * so iOS, Android, WhatsApp Desktop, and WhatsApp Web jump directly into the exact chat.
 */
export const buildWhatsAppUrl = (
  whatsappNumber: string | undefined,
  message?: string
): string => {
  const phone = formatWhatsAppNumber(whatsappNumber);
  if (!message || !message.trim()) {
    return `https://wa.me/${phone}`;
  }
  return `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;
};

/**
 * Formats a clean, reliable, universally compatible WhatsApp order message.
 */
export const buildWhatsAppOrderMessage = (order: WhatsAppOrderDetails): string => {
  const dateFormatted = new Date().toLocaleString('ar-EG', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });

  const lines: string[] = [
    '*طلب شراء جديد - متجر توزا (TOUZA)*',
    '----------------',
    `*رقم الطلب:* #${order.orderNumber}`,
    `*تاريخ الطلب:* ${dateFormatted}`,
    '----------------',
    '*بيانات المستلم والتوصيل:*',
    `- الاسم: ${order.customerName}`,
    `- رقم الهاتف: ${order.customerPhone}`,
    order.governorate ? `- المحافظة: ${order.governorate}` : '',
    `- العنوان: ${order.address}${order.apartment ? ` (${order.apartment})` : ''}`,
    order.notes ? `- ملاحظات: ${order.notes}` : '',
    '----------------',
    '*المنتجات المطلوبة:*',
  ];

  order.items.forEach((item, index) => {
    lines.push(`${index + 1}. *${item.title}*`);
    const specs: string[] = [];
    if (item.selectedColor) specs.push(`اللون: ${item.selectedColor}`);
    if (item.selectedSize) specs.push(`المقاس: ${item.selectedSize}`);
    specs.push(`الكمية: ${item.quantity}`);
    specs.push(`السعر: ${item.price * item.quantity} ج.م`);
    lines.push(`   ${specs.join(' | ')}`);
  });

  lines.push('----------------');
  lines.push('*ملخص الحساب:*');
  lines.push(`- المجموع الفرعي: ${order.subtotal} ج.م`);

  if (order.discountAmount && order.discountAmount > 0) {
    const promoLabel = order.promoCode ? ` (كود: ${order.promoCode})` : '';
    lines.push(`- الخصم: -${order.discountAmount} ج.م${promoLabel}`);
  }

  lines.push(
    order.shippingFee > 0
      ? `- مصاريف الشحن: ${order.shippingFee} ج.م`
      : '- مصاريف الشحن: مجاني'
  );

  lines.push(`- *الإجمالي النهائي:* ${order.total} ج.م`);
  lines.push(`- *طريقة الدفع:* ${order.paymentMethod}`);
  lines.push('----------------');
  lines.push('برجاء تأكيد استلام الطلب وتحديد موعد الشحن.');

  return lines.filter((l) => l !== '').join('\n');
};

/**
 * Builds the direct WhatsApp order URL for CheckoutView using universal wa.me deep-link.
 */
export const getWhatsAppOrderUrl = (
  whatsappNumber: string | undefined,
  order: WhatsAppOrderDetails
): string => {
  const text = buildWhatsAppOrderMessage(order);
  return buildWhatsAppUrl(whatsappNumber, text);
};

/**
 * Direct WhatsApp order link for a single product from ProductDetail.
 */
export const getDirectProductWhatsAppUrl = (
  whatsappNumber: string | undefined,
  productName: string,
  price: number,
  selectedColor?: string,
  selectedSize?: string
): string => {
  const lines = [
    '*مرحباً توزا (TOUZA)*',
    'أود طلب المنتج التالي مباشرة:',
    `- *المنتج:* ${productName}`,
    `- *السعر:* ${price} ج.م`,
    selectedColor ? `- *اللون:* ${selectedColor}` : '',
    selectedSize ? `- *المقاس:* ${selectedSize}` : '',
    '',
    'هل المنتج متاح للشحن؟',
  ].filter((l) => l !== '');

  return buildWhatsAppUrl(whatsappNumber, lines.join('\n'));
};

/**
 * Direct WhatsApp order link for the entire shopping bag straight from CartDrawer.
 */
export const getCartWhatsAppUrl = (
  whatsappNumber: string | undefined,
  cartItems: CartItem[],
  subtotal: number,
  shippingFee: number,
  language: 'ar' | 'en' = 'ar'
): string => {
  const total = subtotal + shippingFee;
  const lines: string[] = [
    '*طلب شراء جديد من سلة متجر توزا (TOUZA)*',
    '----------------',
    '*المنتجات المختارة:*',
  ];

  cartItems.forEach((item, index) => {
    const title =
      language === 'ar'
        ? item.product.nameAr || item.product.name
        : item.product.name;
    lines.push(`${index + 1}. *${title}*`);
    const specs: string[] = [];
    if (item.selectedColor) specs.push(`اللون: ${item.selectedColor}`);
    if (item.selectedSize) specs.push(`المقاس: ${item.selectedSize}`);
    specs.push(`الكمية: ${item.quantity}`);
    specs.push(`السعر: ${item.product.price * item.quantity} ج.م`);
    lines.push(`   ${specs.join(' | ')}`);
  });

  lines.push('----------------');
  lines.push(`- المجموع الفرعي: ${subtotal} ج.م`);
  lines.push(
    shippingFee > 0
      ? `- مصاريف الشحن: ${shippingFee} ج.م`
      : '- مصاريف الشحن: مجاني'
  );
  lines.push(`- *الإجمالي المطلوب:* ${total} ج.م`);
  lines.push('----------------');
  lines.push('برجاء تأكيد الطلب وإبلاغي بموعد الشحن والتوصيل.');

  return buildWhatsAppUrl(whatsappNumber, lines.join('\n'));
};
