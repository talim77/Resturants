/**
 * Restaurant App - Unified Store & Cloud Sync Layer (Hardened)
 * - Zero hardcoded plaintext admin credentials or default PINs in source
 * - Salted PBKDF2-SHA-256 PIN verification + timed/signed session + brute-force lockout
 * - Server/store-side price calculation on order creation
 * - Shared SecUtil HTML/URL/JSON sanitization
 */

const SecUtil = {
  escapeHTML(str) {
    if (str === undefined || str === null) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  },

  sanitizeImageUrl(rawUrl, fallback = 'https://images.unsplash.com/photo-1546069901-ba9599a7e63c?auto=format&fit=crop&w=600&q=80') {
    if (!rawUrl || typeof rawUrl !== 'string') return fallback;
    const trimmed = rawUrl.trim();
    if (!trimmed) return fallback;
    if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[a-zA-Z0-9+/=\s]+$/i.test(trimmed)) {
      return trimmed;
    }
    if (/^(assets\/|\.\/assets\/)[a-zA-Z0-9_./-]+$/i.test(trimmed) && !trimmed.includes('..')) {
      return trimmed;
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return parsed.toString();
      }
    } catch {
      // invalid URL
    }
    return fallback;
  },

  sanitizeTelHref(rawPhone) {
    const cleaned = String(rawPhone || '').replace(/[^\d+]/g, '');
    if (!cleaned) return 'tel:';
    const normalized = cleaned.startsWith('+')
      ? '+' + cleaned.slice(1).replace(/\+/g, '')
      : cleaned.replace(/\+/g, '');
    return 'tel:' + normalized;
  },

  stripDangerousKeys(val) {
    if (Array.isArray(val)) return val.map(v => this.stripDangerousKeys(v));
    if (val && typeof val === 'object') {
      const clean = {};
      for (const [k, v] of Object.entries(val)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        clean[k] = this.stripDangerousKeys(v);
      }
      return clean;
    }
    return val;
  },

  timingSafeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) {
      diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    }
    return diff === 0;
  },

  generateHex(byteLen = 16) {
    const arr = new Uint8Array(byteLen);
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
      window.crypto.getRandomValues(arr);
    } else {
      for (let i = 0; i < byteLen; i++) arr[i] = Math.floor(Math.random() * 256);
    }
    return Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
  },

  digestSync(input) {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < input.length; i++) {
      const ch = input.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
  },

  async hashPin(pin, saltHex) {
    const cleanPin = String(pin || '').trim();
    const salt = saltHex || this.generateHex(16);
    try {
      if (window.crypto && window.crypto.subtle) {
        const enc = new TextEncoder();
        const keyMat = await window.crypto.subtle.importKey('raw', enc.encode(cleanPin), 'PBKDF2', false, ['deriveBits']);
        const saltBytes = new Uint8Array(Math.floor(salt.length / 2));
        for (let i = 0; i < saltBytes.length; i++) {
          saltBytes[i] = parseInt(salt.slice(i * 2, i * 2 + 2), 16) || 0;
        }
        const derived = await window.crypto.subtle.deriveBits(
          { name: 'PBKDF2', salt: saltBytes, iterations: 100000, hash: 'SHA-256' },
          keyMat,
          256
        );
        return {
          hash: 'pbkdf2_' + Array.from(new Uint8Array(derived)).map(b => b.toString(16).padStart(2, '0')).join(''),
          salt
        };
      }
    } catch {}
    let acc = salt + ':' + cleanPin;
    for (let i = 0; i < 500; i++) acc = this.digestSync(acc + ':' + i);
    return { hash: 'fb_' + acc, salt };
  }
};

window.SecUtil = SecUtil;

const STORAGE_KEYS = {
  RESTAURANT: 'resturant_info',
  ADMIN_AUTH: 'resturant_admin_auth',
  MENU: 'resturant_menu',
  ORDERS: 'resturant_orders',
  FIREBASE_CONFIG: 'resturant_firebase_config',
  ADMIN_SESSION: 'resturant_admin_session',
  ADMIN_SESSION_SECRET: 'resturant_admin_session_secret',
  ADMIN_LOCKOUT: 'resturant_admin_lockout'
};

const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_MS = 60 * 1000;

// Public restaurant display profile ONLY (zero admin credentials)
const DEFAULT_RESTAURANT_INFO = {
  isSetupDone: true,
  name: 'Patna Biriyani',
  tagline: 'Fresh Flavors & Health meals',
  currency: '₹',
  tableCount: 15
};

const DEFAULT_MENU_ITEMS = [
  {
    id: 'item_1',
    name: 'Paneer Butter Masala',
    category: 'Main Course',
    price: 240,
    isVeg: true,
    description: 'Fresh cottage cheese cubes cooked in rich, creamy tomato and cashew butter gravy.',
    image: 'https://images.unsplash.com/photo-1631452180519-c014fe946bc7?auto=format&fit=crop&w=600&q=80',
    isAvailable: true
  },
  {
    id: 'item_2',
    name: 'Dal Makhani',
    category: 'Main Course',
    price: 190,
    isVeg: true,
    description: 'Slow-cooked black lentils with fresh cream, butter, and authentic desi spices.',
    image: 'https://images.unsplash.com/photo-1546833999-b9f581a1996d?auto=format&fit=crop&w=600&q=80',
    isAvailable: true
  },
  {
    id: 'item_3',
    name: 'Crispy Veg Spring Rolls',
    category: 'Starters',
    price: 150,
    isVeg: true,
    description: 'Crisp golden rolls filled with shredded seasonal vegetables served with sweet chili dip.',
    image: 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=600&q=80',
    isAvailable: true
  },
  {
    id: 'item_4',
    name: 'Paneer Tikka Tandoori',
    category: 'Starters',
    price: 220,
    isVeg: true,
    description: 'Marinated paneer and capsicum skewers grilled in traditional clay oven with mint chutney.',
    image: 'https://images.unsplash.com/photo-1567188040759-fb8a883dc6d8?auto=format&fit=crop&w=600&q=80',
    isAvailable: true
  },
  {
    id: 'item_5',
    name: 'Butter Naan / Roti Basket',
    category: 'Main Course',
    price: 60,
    isVeg: true,
    description: 'Soft tandoori bread brushed with melted butter and fresh coriander.',
    image: 'https://images.unsplash.com/photo-1626074353765-517a681e40be?auto=format&fit=crop&w=600&q=80',
    isAvailable: true
  },
  {
    id: 'item_6',
    name: 'Dum Biryani (Veg Handi)',
    category: 'Main Course',
    price: 210,
    isVeg: true,
    description: 'Fragrant basmati rice layered with garden vegetables, saffron and fried onions. Served with raita.',
    image: 'https://images.unsplash.com/photo-1563379091339-03b21ab4a4f8?auto=format&fit=crop&w=600&q=80',
    isAvailable: true
  },
  {
    id: 'item_7',
    name: 'Veg Cheese Grilled Burger',
    category: 'Fast Food',
    price: 120,
    isVeg: true,
    description: 'Crispy spiced vegetable patty topped with cheese slice, fresh lettuce, and house mayo.',
    image: 'https://images.unsplash.com/photo-1568901346375-23c9450c58cd?auto=format&fit=crop&w=600&q=80',
    isAvailable: true
  },
  {
    id: 'item_8',
    name: 'Peri Peri French Fries',
    category: 'Fast Food',
    price: 99,
    isVeg: true,
    description: 'Hot & crispy golden potato fries tossed in spicy peri peri seasoning.',
    image: 'https://images.unsplash.com/photo-1573080496219-bb080dd4f877?auto=format&fit=crop&w=600&q=80',
    isAvailable: true
  },
  {
    id: 'item_9',
    name: 'Cold Coffee with Ice Cream',
    category: 'Beverages',
    price: 110,
    isVeg: true,
    description: 'Thick and frothy chilled coffee blend topped with a scoop of vanilla ice cream and chocolate drizzle.',
    image: 'https://images.unsplash.com/photo-1517701550927-30cf4ba1dba5?auto=format&fit=crop&w=600&q=80',
    isAvailable: true
  },
  {
    id: 'item_10',
    name: 'Gulab Jamun (2 Pcs)',
    category: 'Desserts',
    price: 70,
    isVeg: true,
    description: 'Warm, soft milk-solid dumplings soaked in rose and cardamom sugar syrup.',
    image: 'https://images.unsplash.com/photo-1596797038530-2c107229654b?auto=format&fit=crop&w=600&q=80',
    isAvailable: true
  }
];

class AppStore {
  constructor() {
    this.subscribers = {
      restaurant: [],
      menu: [],
      orders: []
    };

    this.firebaseApp = null;
    this.firestore = null;
    this.isCloudConnected = false;
    this.isAdminPage = typeof document !== 'undefined' && Boolean(document.getElementById('admin-login-card'));

    window.addEventListener('storage', (e) => {
      if (e.key === STORAGE_KEYS.ORDERS) {
        this.notify('orders', this.getOrders());
      } else if (e.key === STORAGE_KEYS.MENU) {
        this.notify('menu', this.getMenu());
      } else if (e.key === STORAGE_KEYS.RESTAURANT) {
        this.notify('restaurant', this.getRestaurant());
      }
    });

    this.initCloud();
  }

  // --- PUB/SUB ---
  subscribe(event, callback) {
    if (!this.subscribers[event]) {
      this.subscribers[event] = [];
    }
    this.subscribers[event].push(callback);
    return () => {
      this.subscribers[event] = this.subscribers[event].filter(cb => cb !== callback);
    };
  }

  notify(event, data) {
    if (this.subscribers[event]) {
      this.subscribers[event].forEach(cb => {
        try {
          cb(data);
        } catch (err) {
          console.error(`Error in subscriber for ${event}:`, err);
        }
      });
    }
  }

  _sanitizePublicRestaurant(data) {
    const clean = SecUtil.stripDangerousKeys(data || {});
    return {
      isSetupDone: true,
      name: String(clean.name || DEFAULT_RESTAURANT_INFO.name).slice(0, 120),
      tagline: String(clean.tagline || DEFAULT_RESTAURANT_INFO.tagline).slice(0, 180),
      currency: String(clean.currency || DEFAULT_RESTAURANT_INFO.currency).slice(0, 8),
      tableCount: Math.max(1, Math.min(200, parseInt(clean.tableCount, 10) || DEFAULT_RESTAURANT_INFO.tableCount)),
      updatedAt: clean.updatedAt || null
    };
  }

  // --- RESTAURANT INFO (PUBLIC DISPLAY ONLY) ---
  getRestaurant() {
    try {
      const data = localStorage.getItem(STORAGE_KEYS.RESTAURANT);
      if (data) {
        const parsed = SecUtil.stripDangerousKeys(JSON.parse(data));
        if (parsed && parsed.name) {
          // If legacy credentials were stored inside resturant_info, strip them out of public storage
          if (parsed.adminPin || parsed.adminId) {
            const safePublic = this._sanitizePublicRestaurant(parsed);
            localStorage.setItem(STORAGE_KEYS.RESTAURANT, JSON.stringify(safePublic));
            return safePublic;
          }
          return this._sanitizePublicRestaurant(parsed);
        }
      }
    } catch (e) {
      console.error('Error reading restaurant info:', e);
    }
    return DEFAULT_RESTAURANT_INFO;
  }

  saveRestaurant(data) {
    const current = this.getRestaurant();
    const updated = this._sanitizePublicRestaurant({
      ...current,
      ...data,
      updatedAt: new Date().toISOString()
    });
    localStorage.setItem(STORAGE_KEYS.RESTAURANT, JSON.stringify(updated));
    this.notify('restaurant', updated);
    this.syncToCloud('restaurant', updated);
    return updated;
  }

  // --- ADMIN CREDENTIAL STORAGE (HASHED, SEPARATE FROM PUBLIC MENU) ---
  _getStoredAdminAuth() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.ADMIN_AUTH);
      if (raw) return SecUtil.stripDangerousKeys(JSON.parse(raw));
    } catch {}
    return null;
  }

  hasAdminCredentials() {
    const auth = this._getStoredAdminAuth();
    return Boolean(auth && auth.adminId && auth.pinHash && auth.pinSalt);
  }

  getAdminId() {
    const auth = this._getStoredAdminAuth();
    return auth && auth.adminId ? auth.adminId : '';
  }

  async setupAdminCredentials(adminId, pin) {
    const cleanId = String(adminId || '').trim().toLowerCase();
    const cleanPin = String(pin || '').trim();
    if (!cleanId || cleanId.length < 2) {
      throw new Error('Admin User ID kam se kam 2 characters ka hona chahiye.');
    }
    if (cleanPin.length < 4) {
      throw new Error('Security PIN kam se kam 4 characters/digits ka hona chahiye.');
    }
    const { hash, salt } = await SecUtil.hashPin(cleanPin);
    const authPayload = {
      adminId: cleanId,
      pinHash: hash,
      pinSalt: salt,
      updatedAt: new Date().toISOString()
    };
    localStorage.setItem(STORAGE_KEYS.ADMIN_AUTH, JSON.stringify(authPayload));
    this._createAdminSession(cleanId);
    this._clearLockout();
    this.syncToCloud('admin_auth', authPayload);
    return { adminId: cleanId };
  }

  async updateAdminCredentials(newAdminId, newPinIfAny) {
    const existing = this._getStoredAdminAuth() || {};
    const cleanId = String(newAdminId || existing.adminId || '').trim().toLowerCase();
    if (!cleanId || cleanId.length < 2) {
      throw new Error('Admin User ID kam se kam 2 characters ka hona chahiye.');
    }
    let pinHash = existing.pinHash;
    let pinSalt = existing.pinSalt;
    if (newPinIfAny && String(newPinIfAny).trim().length > 0) {
      const cleanPin = String(newPinIfAny).trim();
      if (cleanPin.length < 4) {
        throw new Error('Naya PIN kam se kam 4 characters/digits ka hona chahiye.');
      }
      const hashed = await SecUtil.hashPin(cleanPin);
      pinHash = hashed.hash;
      pinSalt = hashed.salt;
    }
    if (!pinHash || !pinSalt) {
      throw new Error('Admin PIN set karna zaroori hai.');
    }
    const authPayload = {
      adminId: cleanId,
      pinHash,
      pinSalt,
      updatedAt: new Date().toISOString()
    };
    localStorage.setItem(STORAGE_KEYS.ADMIN_AUTH, JSON.stringify(authPayload));
    this.syncToCloud('admin_auth', authPayload);
    return { adminId: cleanId };
  }

  _getSessionSecret() {
    let secret = sessionStorage.getItem(STORAGE_KEYS.ADMIN_SESSION_SECRET);
    if (!secret) {
      secret = SecUtil.generateHex(24);
      sessionStorage.setItem(STORAGE_KEYS.ADMIN_SESSION_SECRET, secret);
    }
    return secret;
  }

  _createAdminSession(adminId) {
    const nonce = SecUtil.generateHex(12);
    const exp = Date.now() + SESSION_TTL_MS;
    const sig = SecUtil.digestSync(`${this._getSessionSecret()}:${adminId}:${nonce}:${exp}`);
    sessionStorage.setItem(STORAGE_KEYS.ADMIN_SESSION, JSON.stringify({
      adminId,
      nonce,
      exp,
      sig
    }));
  }

  _getLockoutRemainingSec() {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEYS.ADMIN_LOCKOUT);
      if (!raw) return 0;
      const parsed = JSON.parse(raw);
      if (parsed.lockedUntil && Date.now() < parsed.lockedUntil) {
        return Math.ceil((parsed.lockedUntil - Date.now()) / 1000);
      }
      if (parsed.lockedUntil && Date.now() >= parsed.lockedUntil) {
        sessionStorage.removeItem(STORAGE_KEYS.ADMIN_LOCKOUT);
      }
      return 0;
    } catch {
      return 0;
    }
  }

  _recordFailedLogin() {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEYS.ADMIN_LOCKOUT);
      const data = raw ? JSON.parse(raw) : { attempts: 0 };
      const attempts = (data.attempts || 0) + 1;
      if (attempts >= MAX_LOGIN_ATTEMPTS) {
        sessionStorage.setItem(STORAGE_KEYS.ADMIN_LOCKOUT, JSON.stringify({ attempts, lockedUntil: Date.now() + LOCKOUT_MS }));
        return { locked: true, waitSec: Math.ceil(LOCKOUT_MS / 1000) };
      }
      sessionStorage.setItem(STORAGE_KEYS.ADMIN_LOCKOUT, JSON.stringify({ attempts }));
      return { locked: false, attemptsLeft: MAX_LOGIN_ATTEMPTS - attempts };
    } catch {
      return { locked: false, attemptsLeft: MAX_LOGIN_ATTEMPTS };
    }
  }

  _clearLockout() {
    try {
      sessionStorage.removeItem(STORAGE_KEYS.ADMIN_LOCKOUT);
    } catch {}
  }

  async verifyAdmin(adminId, pin) {
    const waitSec = this._getLockoutRemainingSec();
    if (waitSec > 0) {
      return { ok: false, message: `Bahut zyada galat tries. Kripya ${waitSec}s baad dobara try karein.` };
    }

    const auth = this._getStoredAdminAuth();
    if (!auth || !auth.adminId || !auth.pinHash || !auth.pinSalt) {
      return { ok: false, needsSetup: true, message: 'Admin account setup nahi hai.' };
    }

    const inputId = String(adminId || '').trim().toLowerCase();
    const inputPin = String(pin || '').trim();
    const { hash } = await SecUtil.hashPin(inputPin, auth.pinSalt);

    const idOk = SecUtil.timingSafeEqual(inputId, String(auth.adminId).toLowerCase());
    const pinOk = SecUtil.timingSafeEqual(hash, auth.pinHash);

    if (idOk && pinOk) {
      this._clearLockout();
      this._createAdminSession(auth.adminId);
      return { ok: true };
    }

    const lock = this._recordFailedLogin();
    if (lock.locked) {
      return { ok: false, message: `5 galat tries! Security lockout active (${lock.waitSec}s wait karein).` };
    }
    return { ok: false, message: `Galat Admin ID ya PIN! (${lock.attemptsLeft} attempts baaki)` };
  }

  isAdminAuthenticated() {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEYS.ADMIN_SESSION);
      if (!raw) return false;
      const data = JSON.parse(raw);
      if (!data || !data.adminId || !data.nonce || !data.exp || !data.sig) return false;
      if (Date.now() > data.exp) {
        this.adminLogout();
        return false;
      }
      const expected = SecUtil.digestSync(`${this._getSessionSecret()}:${data.adminId}:${data.nonce}:${data.exp}`);
      return SecUtil.timingSafeEqual(data.sig, expected);
    } catch {
      return false;
    }
  }

  adminLogout() {
    sessionStorage.removeItem(STORAGE_KEYS.ADMIN_SESSION);
  }

  // --- MENU MANAGEMENT ---
  getMenu() {
    try {
      const data = localStorage.getItem(STORAGE_KEYS.MENU);
      if (data) {
        const parsed = SecUtil.stripDangerousKeys(JSON.parse(data));
        if (parsed && Array.isArray(parsed) && parsed.length > 0) {
          return parsed.map(item => ({
            ...item,
            image: SecUtil.sanitizeImageUrl(item.image)
          }));
        }
      }
    } catch (e) {
      console.error('Error reading menu:', e);
    }
    return DEFAULT_MENU_ITEMS;
  }

  saveMenu(menuItems) {
    const cleanItems = (Array.isArray(menuItems) ? menuItems : []).map(item => ({
      ...item,
      name: String(item.name || '').slice(0, 120),
      category: String(item.category || 'General').slice(0, 80),
      price: Math.max(0, parseFloat(item.price) || 0),
      description: String(item.description || '').slice(0, 500),
      image: SecUtil.sanitizeImageUrl(item.image)
    }));
    localStorage.setItem(STORAGE_KEYS.MENU, JSON.stringify(cleanItems));
    this.notify('menu', cleanItems);
    this.syncToCloud('menu', cleanItems);
    return cleanItems;
  }

  addMenuItem(item) {
    const menu = [...this.getMenu()];
    const newItem = {
      id: 'item_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
      name: String(item.name || '').trim().slice(0, 120),
      category: String(item.category || '').trim().slice(0, 80) || 'General',
      price: Math.max(0, parseFloat(item.price) || 0),
      isVeg: item.isVeg !== false,
      description: item.description ? String(item.description).trim().slice(0, 500) : '',
      image: SecUtil.sanitizeImageUrl(item.image),
      isAvailable: item.isAvailable !== false,
      createdAt: new Date().toISOString()
    };
    menu.push(newItem);
    this.saveMenu(menu);
    return newItem;
  }

  updateMenuItem(id, updates) {
    const menu = [...this.getMenu()];
    const index = menu.findIndex(i => i.id === id);
    if (index !== -1) {
      const safeUpdates = { ...updates };
      if (safeUpdates.image !== undefined) {
        safeUpdates.image = SecUtil.sanitizeImageUrl(safeUpdates.image);
      }
      menu[index] = { ...menu[index], ...safeUpdates, updatedAt: new Date().toISOString() };
      this.saveMenu(menu);
      return menu[index];
    }
    return null;
  }

  deleteMenuItem(id) {
    const menu = this.getMenu().filter(i => i.id !== id);
    this.saveMenu(menu);
    return true;
  }

  toggleItemAvailability(id) {
    const menu = [...this.getMenu()];
    const item = menu.find(i => i.id === id);
    if (item) {
      item.isAvailable = !item.isAvailable;
      this.saveMenu(menu);
      return item.isAvailable;
    }
    return null;
  }

  loadDefaultMenu() {
    this.saveMenu(DEFAULT_MENU_ITEMS);
  }

  // --- ORDERS MANAGEMENT (STORE-SIDE PRICE & QUANTITY VERIFICATION) ---
  getOrders() {
    try {
      const data = localStorage.getItem(STORAGE_KEYS.ORDERS);
      if (data) {
        const parsed = SecUtil.stripDangerousKeys(JSON.parse(data));
        return Array.isArray(parsed) ? parsed : [];
      }
      return [];
    } catch (e) {
      console.error('Error reading orders:', e);
      return [];
    }
  }

  createOrder(orderData) {
    const menu = this.getMenu();
    const rawItems = Array.isArray(orderData.items) ? orderData.items : [];
    const verifiedItems = [];

    for (const rawItem of rawItems) {
      const menuItem = menu.find(m => m.id === rawItem.id && m.isAvailable !== false);
      if (!menuItem) continue;
      const qty = Math.max(1, Math.min(50, parseInt(rawItem.quantity, 10) || 1));
      verifiedItems.push({
        id: menuItem.id,
        name: menuItem.name,
        price: Math.max(0, Number(menuItem.price) || 0),
        isVeg: Boolean(menuItem.isVeg),
        image: SecUtil.sanitizeImageUrl(menuItem.image),
        quantity: qty
      });
    }

    if (verifiedItems.length === 0) {
      throw new Error('Kripya valid available menu items select karein.');
    }

    const computedTotal = verifiedItems.reduce((sum, item) => sum + item.price * item.quantity, 0);
    const tableNo = String(orderData.tableNo || '').trim().slice(0, 20);
    const customerPhone = String(orderData.customerPhone || '').replace(/[^\d+\-\s]/g, '').trim().slice(0, 20);
    const customerName = orderData.customerName ? String(orderData.customerName).trim().slice(0, 80) : '';

    if (!tableNo) throw new Error('Table Number zaroori hai.');
    if (customerPhone.replace(/\D/g, '').length < 10) throw new Error('Valid 10-digit mobile number zaroori hai.');

    const orders = this.getOrders();
    const orderNumber = 100 + orders.length + 1;
    const newOrder = {
      id: `ORD-${orderNumber}-${Math.floor(10 + Math.random() * 90)}`,
      tableNo,
      customerPhone,
      customerName,
      items: verifiedItems,
      totalAmount: computedTotal,
      paymentMode: 'CASH',
      status: 'pending',
      placedAt: Date.now(),
      placedAtTime: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      timerSeconds: 300
    };

    orders.unshift(newOrder);
    localStorage.setItem(STORAGE_KEYS.ORDERS, JSON.stringify(orders));
    this.notify('orders', orders);
    this.syncToCloud('orders', orders);

    return newOrder;
  }

  updateOrderStatus(orderId, newStatus) {
    const allowed = new Set(['pending', 'preparing', 'ready', 'completed', 'cancelled']);
    if (!allowed.has(newStatus)) return null;
    const orders = this.getOrders();
    const order = orders.find(o => o.id === orderId);
    if (order) {
      order.status = newStatus;
      order.updatedAt = Date.now();
      localStorage.setItem(STORAGE_KEYS.ORDERS, JSON.stringify(orders));
      this.notify('orders', orders);
      this.syncToCloud('orders', orders);
      return order;
    }
    return null;
  }

  // --- CLOUD FIREBASE CONFIG (NO HARDCODED CONFIG IN STORE.JS) ---
  getFirebaseConfig() {
    if (typeof window !== 'undefined' && window.FIREBASE_CONFIG && window.FIREBASE_CONFIG.apiKey && window.FIREBASE_CONFIG.projectId) {
      return window.FIREBASE_CONFIG;
    }
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.FIREBASE_CONFIG);
      return raw ? SecUtil.stripDangerousKeys(JSON.parse(raw)) : null;
    } catch {
      return null;
    }
  }

  saveFirebaseConfig(config) {
    localStorage.setItem(STORAGE_KEYS.FIREBASE_CONFIG, JSON.stringify(SecUtil.stripDangerousKeys(config)));
    this.initCloud();
  }

  async initCloud() {
    const config = this.getFirebaseConfig();
    if (!config || !config.apiKey || !config.projectId) {
      this.isCloudConnected = false;
      return;
    }

    try {
      const { initializeApp, getApps, getApp } = await import('https://www.gstatic.com/firebasejs/10.8.0/firebase-app.js');
      const { getFirestore, doc, setDoc, onSnapshot, getDoc } = await import('https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js');

      this.firebaseApp = getApps().length === 0 ? initializeApp(config) : getApp();
      this.firestore = getFirestore(this.firebaseApp);
      this.isCloudConnected = true;

      const restaurantId = config.projectId;

      // 1. Public Restaurant Display Info ONLY (never read or write credentials here)
      const infoRef = doc(this.firestore, 'restaurants', restaurantId, 'data', 'info');
      try {
        const infoSnap = await getDoc(infoRef);
        if (infoSnap.exists()) {
          const safeInfo = this._sanitizePublicRestaurant(infoSnap.data());
          localStorage.setItem(STORAGE_KEYS.RESTAURANT, JSON.stringify(safeInfo));
          this.notify('restaurant', safeInfo);
        }
      } catch (err) {
        console.warn('Info sync fetch notice:', err.message);
      }

      onSnapshot(infoRef, (docSnap) => {
        if (docSnap.exists()) {
          const safeInfo = this._sanitizePublicRestaurant(docSnap.data());
          localStorage.setItem(STORAGE_KEYS.RESTAURANT, JSON.stringify(safeInfo));
          this.notify('restaurant', safeInfo);
        }
      }, (err) => console.warn('Info listener notice:', err.message));

      // 2. Menu Items (Public Read)
      const menuRef = doc(this.firestore, 'restaurants', restaurantId, 'data', 'menu');
      try {
        const menuSnap = await getDoc(menuRef);
        if (menuSnap.exists()) {
          const cloudMenu = menuSnap.data().items || [];
          if (cloudMenu.length > 0) {
            localStorage.setItem(STORAGE_KEYS.MENU, JSON.stringify(cloudMenu));
            this.notify('menu', this.getMenu());
          }
        }
      } catch (err) {
        console.warn('Menu sync fetch notice:', err.message);
      }

      onSnapshot(menuRef, (docSnap) => {
        if (docSnap.exists()) {
          const cloudMenu = docSnap.data().items || [];
          if (cloudMenu.length > 0) {
            localStorage.setItem(STORAGE_KEYS.MENU, JSON.stringify(cloudMenu));
            this.notify('menu', this.getMenu());
          }
        }
      }, (err) => console.warn('Menu listener notice:', err.message));

      // 3. Orders & Admin Auth sync ONLY on Admin Portal (never expose customer phone numbers on customer menu)
      if (this.isAdminPage) {
        const ordersRef = doc(this.firestore, 'restaurants', restaurantId, 'data', 'orders');
        onSnapshot(ordersRef, (docSnap) => {
          if (docSnap.exists()) {
            const cloudOrders = docSnap.data().list || [];
            localStorage.setItem(STORAGE_KEYS.ORDERS, JSON.stringify(cloudOrders));
            this.notify('orders', this.getOrders());
          }
        }, (err) => console.warn('Orders listener notice:', err.message));

        const adminAuthRef = doc(this.firestore, 'restaurants', restaurantId, 'data', 'admin_auth');
        onSnapshot(adminAuthRef, (docSnap) => {
          if (docSnap.exists()) {
            const authData = SecUtil.stripDangerousKeys(docSnap.data());
            if (authData && authData.adminId && authData.pinHash && authData.pinSalt) {
              localStorage.setItem(STORAGE_KEYS.ADMIN_AUTH, JSON.stringify(authData));
            }
          }
        }, (err) => console.warn('Admin auth sync notice:', err.message));
      }
    } catch (err) {
      console.warn('Firebase Cloud setup notice (using local storage fallback):', err.message);
      this.isCloudConnected = false;
    }
  }

  async syncToCloud(type, data) {
    if (!this.isCloudConnected || !this.firestore) return;
    try {
      const config = this.getFirebaseConfig();
      if (!config || !config.projectId) return;
      const restaurantId = config.projectId;
      const { doc, setDoc } = await import('https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js');

      if (type === 'orders') {
        await setDoc(doc(this.firestore, 'restaurants', restaurantId, 'data', 'orders'), { list: data, updatedAt: Date.now() }, { merge: true });
      } else if (type === 'menu') {
        await setDoc(doc(this.firestore, 'restaurants', restaurantId, 'data', 'menu'), { items: data, updatedAt: Date.now() }, { merge: true });
      } else if (type === 'restaurant') {
        await setDoc(doc(this.firestore, 'restaurants', restaurantId, 'data', 'info'), this._sanitizePublicRestaurant(data), { merge: true });
      } else if (type === 'admin_auth' && this.isAdminPage) {
        await setDoc(doc(this.firestore, 'restaurants', restaurantId, 'data', 'admin_auth'), data, { merge: true });
      }
    } catch (e) {
      console.warn('Sync to cloud notice:', e.message);
    }
  }

  // --- BACKUP & EXPORT (EXCLUDES AUTH CREDENTIALS) ---
  exportBackup() {
    return JSON.stringify({
      restaurant: this.getRestaurant(),
      menu: this.getMenu(),
      orders: this.getOrders(),
      exportedAt: new Date().toISOString()
    }, null, 2);
  }

  importBackup(jsonString) {
    try {
      const data = SecUtil.stripDangerousKeys(JSON.parse(jsonString));
      if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
      if (data.restaurant) this.saveRestaurant(data.restaurant);
      if (Array.isArray(data.menu)) this.saveMenu(data.menu);
      if (Array.isArray(data.orders)) {
        localStorage.setItem(STORAGE_KEYS.ORDERS, JSON.stringify(data.orders));
        this.notify('orders', this.getOrders());
        this.syncToCloud('orders', this.getOrders());
      }
      return true;
    } catch (e) {
      console.error('Import error:', e);
      return false;
    }
  }
}

window.store = new AppStore();
