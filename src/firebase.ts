import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  sendPasswordResetEmail,
  verifyPasswordResetCode,
  confirmPasswordReset,
  ActionCodeSettings,
  updateProfile,
  User,
} from 'firebase/auth';
import {
  getFirestore,
  initializeFirestore,
  memoryLocalCache,
  setLogLevel,
  collection,
  doc,
  getDoc,
  getDocFromServer,
  setDoc,
  deleteDoc,
  getDocs,
  getDocsFromServer,
  onSnapshot,
  query,
  where,
  orderBy,
  serverTimestamp,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';
import { DEFAULT_REVIEWS } from './data/defaultReviews';
import { DEFAULT_CATEGORIES, CATEGORIES_VERSION } from './data/defaultCategories';
import { PRODUCTS, CATALOG_VERSION } from './data/products';
import { Category, Product, StoreSettings, PromoCode, TouzaUser } from './types';
import { ensureAutoOptimizedCloudinaryUrl } from './utils/cloudinary';
import {
  adminDbRequest,
  getAdminBearerToken,
  AdminDbListResponse,
  AdminDbGetResponse,
  AdminDbWriteResponse,
} from './utils/adminDbClient';
export type { TouzaUser };

// Initialize Firebase
const resolvedFirebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || firebaseConfig.apiKey,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || firebaseConfig.authDomain,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || firebaseConfig.projectId,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || firebaseConfig.storageBucket,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || firebaseConfig.messagingSenderId,
  appId: import.meta.env.VITE_FIREBASE_APP_ID || firebaseConfig.appId,
  firestoreDatabaseId: import.meta.env.VITE_FIREBASE_FIRESTORE_DATABASE_ID || firebaseConfig.firestoreDatabaseId,
};

const app = initializeApp(resolvedFirebaseConfig);

// Initialize Auth
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

// Suppress verbose backend connection warnings
try {
  setLogLevel('silent');
} catch {}

// Initialize Firestore with memoryLocalCache (instant localStorage cache handles offline/reload persistence)
// Avoids iOS Safari IndexedDB multi-tab deadlocks and stale IndexedDB reads while keeping realtime onSnapshot fast
let firestoreInstance;
try {
  firestoreInstance = initializeFirestore(
    app,
    {
      localCache: memoryLocalCache(),
      experimentalAutoDetectLongPolling: true,
    },
    resolvedFirebaseConfig.firestoreDatabaseId
  );
} catch {
  firestoreInstance = resolvedFirebaseConfig.firestoreDatabaseId
    ? getFirestore(app, resolvedFirebaseConfig.firestoreDatabaseId)
    : getFirestore(app);
}

export const db = firestoreInstance;

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
  rethrow = false
): void {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid ?? null,
      email: auth.currentUser?.email ?? null,
      emailVerified: auth.currentUser?.emailVerified ?? null,
      isAnonymous: auth.currentUser?.isAnonymous ?? null,
      tenantId: auth.currentUser?.tenantId ?? null,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
  if (rethrow) {
    throw new Error(JSON.stringify(errInfo));
  }
}

async function testConnection() {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return;
  }
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      // Retry once after brief warm-up in case the first long-polling channel was still establishing
      await new Promise((resolve) => setTimeout(resolve, 1500));
      try {
        await getDocFromServer(doc(db, 'test', 'connection'));
      } catch (retryError) {
        if (
          retryError instanceof Error &&
          retryError.message.includes('the client is offline') &&
          (typeof navigator === 'undefined' || navigator.onLine !== false)
        ) {
          console.warn('Firestore connection check: client temporarily offline or restricted network.');
        }
      }
    }
  }
}
if (typeof window !== 'undefined') {
  testConnection();
}

// Helper to timeout long-hanging Firestore requests (e.g. offline/network latency/Safari ITP)
const fetchWithTimeout = <T>(promise: Promise<T>, timeoutMs = 15000): Promise<T> => {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Firestore operation timed out (offline fallback)'));
    }, timeoutMs);

    promise
      .then((res) => {
        clearTimeout(timer);
        resolve(res);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
};

// Safe JSON stringify helper to prevent cyclic structure errors with Firestore Timestamps, FieldValues, and circular references
export function safeJsonStringify(obj: any, space?: number | string): string {
  try {
    const seen = new WeakSet();

    const clean = (val: any): any => {
      if (val === null || val === undefined) {
        return val;
      }
      const valType = typeof val;
      if (valType === 'string' || valType === 'number' || valType === 'boolean') {
        return val;
      }
      if (valType === 'bigint') {
        return val.toString();
      }
      if (valType === 'function' || valType === 'symbol') {
        return undefined;
      }

      if (valType === 'object') {
        // Handle Firestore Timestamp
        if (typeof val.toDate === 'function') {
          try {
            return val.toDate().toISOString();
          } catch {
            return new Date().toISOString();
          }
        }
        // Handle timestamp-like objects { seconds, nanoseconds }
        if (typeof val.seconds === 'number' && typeof val.nanoseconds === 'number') {
          return new Date(val.seconds * 1000).toISOString();
        }
        // Handle Date objects
        if (val instanceof Date) {
          return isNaN(val.getTime()) ? null : val.toISOString();
        }
        // Handle Firestore DocumentReference / Collections
        if (
          val.constructor &&
          (val.constructor.name === 'DocumentReference' ||
            val.constructor.name === '_DocumentReference' ||
            val.constructor.name === 'CollectionReference' ||
            val.constructor.name === '_CollectionReference' ||
            (val._key && val.firestore))
        ) {
          return val.path || val.id || '[DocumentReference]';
        }
        // Handle Firestore FieldValue
        if (val.constructor && (val.constructor.name === 'FieldValue' || (val as any)._methodName)) {
          return new Date().toISOString();
        }
        // Skip DOM nodes, window, document, and React fiber nodes
        if (
          (typeof window !== 'undefined' && (val instanceof HTMLElement || val === window || val === document)) ||
          val.$$typeof
        ) {
          return undefined;
        }

        // Cyclic structure detection
        if (seen.has(val)) {
          return undefined;
        }
        seen.add(val);

        if (Array.isArray(val)) {
          const resultArr: any[] = [];
          for (let i = 0; i < val.length; i++) {
            try {
              const item = clean(val[i]);
              resultArr.push(item !== undefined ? item : null);
            } catch {
              resultArr.push(null);
            }
          }
          return resultArr;
        }

        const resultObj: Record<string, any> = {};
        const keys = Object.keys(val);
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i];
          if (
            key.startsWith('_') &&
            (key.includes('firestore') || key.includes('client') || key.includes('internal') || key.includes('auth'))
          ) {
            continue;
          }
          try {
            const propVal = clean(val[key]);
            if (propVal !== undefined) {
              resultObj[key] = propVal;
            }
          } catch {
            // Ignore property if getter throws
          }
        }
        return resultObj;
      }

      return undefined;
    };

    const sanitized = clean(obj);
    return JSON.stringify(sanitized, null, space);
  } catch (error) {
    console.warn('safeJsonStringify fallback error:', error);
    try {
      if (Array.isArray(obj)) return '[]';
      if (typeof obj === 'object' && obj !== null) return '{}';
      return JSON.stringify(String(obj));
    } catch {
      return '""';
    }
  }
}

// Recursively strips undefined fields and circular references to prevent Firestore invalid data errors
export function sanitizeForFirestore<T>(obj: T, seen = new WeakSet()): T {
  if (obj === null || obj === undefined) {
    return obj;
  }
  if (Array.isArray(obj)) {
    return obj.map((item) => sanitizeForFirestore(item, seen)) as unknown as T;
  }
  if (typeof obj === 'object' && !(obj instanceof Date) && typeof (obj as any).toDate !== 'function') {
    if (seen.has(obj as object)) {
      return undefined as unknown as T;
    }
    seen.add(obj as object);

    const cleaned: any = {};
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      try {
        const val = (obj as any)[key];
        if (val !== undefined) {
          const sanitizedVal = sanitizeForFirestore(val, seen);
          if (sanitizedVal !== undefined) {
            cleaned[key] = sanitizedVal;
          }
        }
      } catch {
        // Ignore errors
      }
    }
    return cleaned as T;
  }
  return obj;
}

// Sign in with Google
export const signInWithGoogle = async () => {
  try {
    const result = await signInWithPopup(auth, googleProvider);
    const user = result.user;
    
    // Create or update user document in Firestore under 'users/{uid}'
    if (user) {
      try {
        const userDocRef = doc(db, 'users', user.uid);
        const userSnap = await getDoc(userDocRef);

        if (!userSnap.exists()) {
          const newUserData = {
            uid: user.uid,
            name: user.displayName || 'عميل توزا',
            username: user.email ? user.email.split('@')[0] : 'user_' + user.uid.substring(0, 5),
            email: user.email || '',
            phone: user.phoneNumber || 'غير مسجل',
            createdAt: serverTimestamp(),
            provider: 'google',
            photoURL: user.photoURL || '',
            lastLoginAt: serverTimestamp(),
          };
          await setDoc(userDocRef, newUserData);
        } else {
          await setDoc(
            userDocRef,
            {
              lastLoginAt: serverTimestamp(),
              photoURL: user.photoURL || userSnap.data().photoURL || '',
            },
            { merge: true }
          );
        }
      } catch (docError) {
        console.warn('User logged in with Google, but updating user profile doc had non-fatal notice:', docError);
      }
    }
    return user;
  } catch (error) {
    console.error('Google Sign-In Error:', error);
    throw error;
  }
};

// Sign Up with Email & Password
export const signUpWithEmail = async (
  fullName: string,
  username: string,
  email: string,
  phone: string,
  password: string
) => {
  const cleanEmail = email.trim().toLowerCase();
  const result = await createUserWithEmailAndPassword(auth, cleanEmail, password);
  const user = result.user;

  if (user) {
    try {
      await updateProfile(user, { displayName: fullName.trim() });
    } catch (pErr) {
      console.warn('Update profile display name error:', pErr);
    }

    try {
      const userData = {
        uid: user.uid,
        name: fullName.trim(),
        username: username.trim(),
        email: cleanEmail,
        phone: phone.trim(),
        createdAt: serverTimestamp(),
        provider: 'email',
        photoURL: '',
        lastLoginAt: serverTimestamp(),
      };

      await setDoc(doc(db, 'users', user.uid), userData);
    } catch (docErr) {
      console.warn('Firestore user doc creation error (non-fatal):', docErr);
    }
  }

  return user;
};

// Sign In with Email & Password
export const signInWithEmail = async (email: string, password: string) => {
  const cleanEmail = email.trim().toLowerCase();
  const result = await signInWithEmailAndPassword(auth, cleanEmail, password);
  const user = result.user;

  if (user) {
    try {
      await setDoc(
        doc(db, 'users', user.uid),
        { lastLoginAt: serverTimestamp() },
        { merge: true }
      );
    } catch {}
  }

  return user;
};

// Reset Password via Firebase
export const resetPassword = async (email: string) => {
  const cleanEmail = email.trim().toLowerCase();
  
  // Determine production vs dev redirect URL
  const isProd = typeof window !== 'undefined' && window.location.hostname.includes('touza.shop');
  const redirectUrl = isProd ? 'https://touza.shop/reset-password' : `${window.location.origin}/reset-password`;

  const actionCodeSettings: ActionCodeSettings = {
    url: redirectUrl,
    handleCodeInApp: true,
  };

  console.log('[Firebase Auth] Calling sendPasswordResetEmail for:', cleanEmail, 'with redirectUrl:', redirectUrl);
  try {
    await sendPasswordResetEmail(auth, cleanEmail, actionCodeSettings);
    console.log('[Firebase Auth] sendPasswordResetEmail completed successfully for:', cleanEmail);
  } catch (error: any) {
    console.error('[Firebase Auth] sendPasswordResetEmail error:', error?.code, error?.message, error);
    throw error;
  }
};

// Verify Password Reset Code (oobCode)
export const verifyResetCode = async (oobCode: string): Promise<string> => {
  console.log('[Firebase Auth] Verifying password reset code...');
  try {
    const userEmail = await verifyPasswordResetCode(auth, oobCode);
    console.log('[Firebase Auth] Code verified successfully for email:', userEmail);
    return userEmail;
  } catch (error: any) {
    console.error('[Firebase Auth] verifyPasswordResetCode error:', error?.code, error?.message, error);
    throw error;
  }
};

// Confirm New Password with Reset Code
export const confirmNewPassword = async (oobCode: string, newPassword: string): Promise<void> => {
  console.log('[Firebase Auth] Confirming new password...');
  try {
    await confirmPasswordReset(auth, oobCode, newPassword);
    console.log('[Firebase Auth] Password reset confirmed successfully');
  } catch (error: any) {
    console.error('[Firebase Auth] confirmPasswordReset error:', error?.code, error?.message, error);
    throw error;
  }
};

// Get User Profile details from 'users' collection
export const getUserProfile = async (uid: string): Promise<TouzaUser | null> => {
  try {
    const userDocSnap = await getDoc(doc(db, 'users', uid));
    if (userDocSnap.exists()) {
      const data = userDocSnap.data();
      return {
        uid: userDocSnap.id,
        name: data.name || data.displayName || '',
        username: data.username || '',
        email: data.email || '',
        phone: data.phone || '',
        createdAt: data.createdAt,
        provider: data.provider || 'email',
        photoURL: data.photoURL || data.photo || '',
      };
    }
    return null;
  } catch (e) {
    console.error('Failed to fetch user profile:', e);
    return null;
  }
};

// Subscribe to Users list in real-time (Admin Dashboard)
export const subscribeToUsersAdmin = (
  callback: (users: TouzaUser[]) => void
): (() => void) => {
  try {
    const usersRef = collection(db, 'users');
    const unsubscribe = onSnapshot(
      usersRef,
      (snapshot) => {
        const usersList: TouzaUser[] = [];
        snapshot.forEach((docSnap) => {
          const data = docSnap.data();
          let createdAt = data.createdAt;
          if (createdAt && typeof createdAt.toDate === 'function') {
            try { createdAt = createdAt.toDate().toISOString(); } catch { createdAt = new Date().toISOString(); }
          } else if (createdAt && typeof createdAt.seconds === 'number') {
            createdAt = new Date(createdAt.seconds * 1000).toISOString();
          } else if (!createdAt || typeof createdAt === 'object') {
            createdAt = new Date().toISOString();
          }
          usersList.push({
            uid: docSnap.id,
            name: data.name || data.displayName || 'عميل توزا',
            username: data.username || (data.email ? data.email.split('@')[0] : 'user'),
            email: data.email || '',
            phone: data.phone || 'غير مسجل',
            createdAt,
            provider: data.provider || 'email',
            photoURL: data.photoURL || data.photo || '',
            lastLoginAt: data.lastLoginAt,
          });
        });
        usersList.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
        callback(usersList);
      },
      (error) => {
        console.warn('Realtime users listener error:', error);
      }
    );
    return unsubscribe;
  } catch (err) {
    console.error('Could not start realtime users listener:', err);
    return () => {};
  }
};

// Real-time Orders Listener for Admin Dashboard (backed by POST /api/admin/db polling)
export const subscribeToOrdersAdmin = (
  callback: (orders: SavedOrder[]) => void
): (() => void) => {
  let isActive = true;
  let inFlight = false;

  const pollOrders = async () => {
    if (!isActive || inFlight || !getAdminBearerToken()) return;
    inFlight = true;
    try {
      const orders = await getAllOrdersAdmin();
      if (isActive) {
        callback(orders);
      }
    } catch (error) {
      console.warn('Admin orders sync error:', error);
    } finally {
      inFlight = false;
    }
  };

  void pollOrders();

  const intervalId = typeof window !== 'undefined'
    ? window.setInterval(() => {
        if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
          void pollOrders();
        }
      }, 30000)
    : undefined;

  const handleFocus = () => {
    void pollOrders();
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('focus', handleFocus);
  }

  return () => {
    isActive = false;
    if (intervalId !== undefined && typeof window !== 'undefined') {
      window.clearInterval(intervalId);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', handleFocus);
    }
  };
};

// Sign out
export const logOut = async () => {
  return await signOut(auth);
};

// Listen to Auth state changes
export const subscribeToAuth = (callback: (user: User | null) => void) => {
  return onAuthStateChanged(auth, callback);
};

// Interfaces for Orders
export interface FirestoreOrderItem {
  productId: string;
  title: string;
  price: number;
  quantity: number;
  selectedColor: string;
  selectedSize: string;
  image: string;
}

export interface FirestoreOrderData {
  orderNumber: string;
  items: FirestoreOrderItem[];
  subtotal: number;
  discountAmount: number;
  shipping: number;
  total: number;
  status: 'confirmed' | 'processing' | 'shipped' | 'delivered' | 'cancelled';
  shippingAddress: {
    fullName: string;
    street: string;
    apartment?: string;
    city: string;
    state?: string;
    zipCode?: string;
    country: string;
    phone: string;
    notes?: string;
  };
  paymentMethod: string;
  notes?: string;
  promoCode?: string;
  isWhatsAppOrder?: boolean;
}

export interface SavedOrder extends FirestoreOrderData {
  id: string;
  userId: string;
  userEmail: string;
  createdAt: any;
}

// Helper to convert Firestore Timestamps / FieldValues in orders to clean serializable objects
const cleanOrderObject = (data: any): SavedOrder => {
  let createdAtStr = data?.createdAt;
  if (createdAtStr && typeof createdAtStr.toDate === 'function') {
    try {
      createdAtStr = createdAtStr.toDate().toISOString();
    } catch {
      createdAtStr = new Date().toISOString();
    }
  } else if (createdAtStr && typeof createdAtStr.seconds === 'number') {
    createdAtStr = new Date(createdAtStr.seconds * 1000).toISOString();
  } else if (typeof createdAtStr === 'string' && createdAtStr.trim()) {
    createdAtStr = createdAtStr.trim();
  } else {
    createdAtStr = new Date().toISOString();
  }

  return {
    ...data,
    id: data?.id || data?.orderNumber || 'ord-' + Math.random().toString(36).substring(2, 9),
    createdAt: createdAtStr,
  };
};

// Save Order via POST /api/orders (supports both registered users and guest WhatsApp orders)
export const saveUserOrder = async (
  userId?: string,
  userEmail?: string,
  orderData?: FirestoreOrderData
) => {
  if (!orderData) throw new Error('Order data is required');

  const finalUserId = userId || ('guest_' + (orderData.shippingAddress?.phone?.replace(/\D/g, '') || Date.now()));
  const finalEmail = userEmail || (orderData.shippingAddress?.phone ? `${orderData.shippingAddress.phone}@touza-guest.com` : 'guest@touza.com');
  const createdAtIso = new Date().toISOString();

  const payload = {
    userId: finalUserId,
    userEmail: finalEmail,
    ...orderData,
  };

  const response = await fetch('/api/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: safeJsonStringify(payload),
  });

  const contentType = response.headers.get('content-type') || '';
  const result = contentType.includes('application/json')
    ? await response.json().catch(() => null)
    : null;

  if (!response.ok || !result?.ok || typeof result.id !== 'string') {
    const serverMsg =
      result && typeof result.error === 'string'
        ? result.error
        : `HTTP ${response.status} ${response.statusText}`.trim();
    throw new Error(`Order submission failed: ${serverMsg}`);
  }

  const returnOrder: SavedOrder = {
    ...orderData,
    id: result.id,
    userId: finalUserId,
    userEmail: finalEmail,
    createdAt: createdAtIso,
  };

  // Update admin orders cache immediately
  try {
    const cachedOrdersStr = localStorage.getItem('maison_orders_cache');
    const cachedOrders: SavedOrder[] = cachedOrdersStr ? JSON.parse(cachedOrdersStr) : [];
    const filtered = cachedOrders.filter(
      (o) => o.id !== returnOrder.id && o.orderNumber !== returnOrder.orderNumber
    );
    filtered.unshift(returnOrder);
    localStorage.setItem('maison_orders_cache', safeJsonStringify(filtered));
    // Dispatch custom event for real-time instant reflection in Admin Dashboard
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('touza_order_created', { detail: returnOrder }));
    }
  } catch {}

  return returnOrder;
};

// Get User Orders strictly for logged-in User using query with where('userId', '==', userId)
export const getUserOrders = async (userId: string): Promise<SavedOrder[]> => {
  if (!userId) return [];

  // When called from an authenticated admin session, read via POST /api/admin/db
  if (getAdminBearerToken()) {
    try {
      const res = await adminDbRequest<AdminDbListResponse<any>>({
        op: 'list',
        collection: 'orders',
        where: { field: 'userId', op: '==', value: userId },
      });
      const orders = (res.items || []).map((item) => cleanOrderObject(item));
      orders.sort((a, b) => {
        const timeA = typeof a.createdAt === 'string' ? new Date(a.createdAt).getTime() : 0;
        const timeB = typeof b.createdAt === 'string' ? new Date(b.createdAt).getTime() : 0;
        return timeB - timeA;
      });
      return orders;
    } catch (error) {
      console.error('Failed to get customer orders via admin API:', error);
      return [];
    }
  }
  
  try {
    const ordersRef = collection(db, 'orders');
    const q = query(ordersRef, where('userId', '==', userId));
    const snapshot = await fetchWithTimeout(getDocs(q));

    const orders: SavedOrder[] = [];
    snapshot.forEach((docSnap) => {
      orders.push(cleanOrderObject({ id: docSnap.id, ...docSnap.data() }));
    });

    // Merge with user subcollection if any older orders exist
    try {
      const userSubcollRef = collection(db, 'users', userId, 'orders');
      const userSubSnap = await fetchWithTimeout(getDocs(userSubcollRef));
      const existingIds = new Set(orders.map((o) => o.id));
      userSubSnap.forEach((docSnap) => {
        const item = cleanOrderObject({ id: docSnap.id, ...docSnap.data() });
        if (!existingIds.has(item.id)) {
          orders.push(item);
        }
      });
    } catch {}

    orders.sort((a, b) => {
      const timeA = typeof a.createdAt === 'string' ? new Date(a.createdAt).getTime() : 0;
      const timeB = typeof b.createdAt === 'string' ? new Date(b.createdAt).getTime() : 0;
      return timeB - timeA;
    });

    return orders;
  } catch (error) {
    console.warn('Primary query for user orders failed, trying user subcollection fallback:', error);
    try {
      const userSubcollRef = collection(db, 'users', userId, 'orders');
      const snapshot = await fetchWithTimeout(getDocs(userSubcollRef));
      const orders: SavedOrder[] = [];
      snapshot.forEach((docSnap) => {
        orders.push(cleanOrderObject({ id: docSnap.id, ...docSnap.data() }));
      });
      orders.sort((a, b) => {
        const timeA = typeof a.createdAt === 'string' ? new Date(a.createdAt).getTime() : 0;
        const timeB = typeof b.createdAt === 'string' ? new Date(b.createdAt).getTime() : 0;
        return timeB - timeA;
      });
      return orders;
    } catch (fallbackError) {
      console.error('Failed to get user orders:', fallbackError);
      return [];
    }
  }
};

// Admin: Get All Orders across all users
export const getAllOrdersAdmin = async (): Promise<SavedOrder[]> => {
  try {
    const res = await adminDbRequest<AdminDbListResponse<any>>({
      op: 'list',
      collection: 'orders',
    });

    let orders: SavedOrder[] = (res.items || []).map((item) => cleanOrderObject(item));

    // Sort in memory by createdAt descending
    orders.sort((a, b) => {
      const timeA = typeof a.createdAt === 'string' ? new Date(a.createdAt).getTime() : 0;
      const timeB = typeof b.createdAt === 'string' ? new Date(b.createdAt).getTime() : 0;
      return timeB - timeA;
    });

    try {
      const deletedOrders: string[] = JSON.parse(localStorage.getItem('maison_deleted_orders') || '[]');
      if (deletedOrders.length > 0) {
        orders = orders.filter((o) => !deletedOrders.includes(o.id) && !deletedOrders.includes(o.orderNumber));
      }
      localStorage.setItem('maison_orders_cache', safeJsonStringify(orders));
    } catch {}

    return orders;
  } catch (error) {
    console.warn('Notice: Fetching admin orders issue, falling back to cache:', error);
    try {
      return JSON.parse(localStorage.getItem('maison_orders_cache') || '[]');
    } catch {
      return [];
    }
  }
};

// Admin: Update Order Status
export const updateOrderStatusAdmin = async (
  _userId: string,
  orderId: string,
  newStatus: SavedOrder['status']
) => {
  try {
    await adminDbRequest({
      op: 'update',
      collection: 'orders',
      id: orderId,
      data: { status: newStatus },
    });

    try {
      const cachedOrders: SavedOrder[] = JSON.parse(localStorage.getItem('maison_orders_cache') || '[]');
      const updated = cachedOrders.map((o) => (o.id === orderId ? { ...o, status: newStatus } : o));
      localStorage.setItem('maison_orders_cache', safeJsonStringify(updated));
    } catch {}

    return true;
  } catch (error) {
    console.error('Failed to update order status:', error);
    throw error;
  }
};

// Admin: Delete Order
export const deleteOrderAdmin = async (_userId: string, orderId: string) => {
  try {
    await adminDbRequest({
      op: 'delete',
      collection: 'orders',
      id: orderId,
    });

    try {
      const cachedOrders: SavedOrder[] = JSON.parse(localStorage.getItem('maison_orders_cache') || '[]');
      const filtered = cachedOrders.filter((o) => o.id !== orderId && o.orderNumber !== orderId);
      localStorage.setItem('maison_orders_cache', safeJsonStringify(filtered));

      const deletedOrders: string[] = JSON.parse(localStorage.getItem('maison_deleted_orders') || '[]');
      if (!deletedOrders.includes(orderId)) {
        deletedOrders.push(orderId);
        localStorage.setItem('maison_deleted_orders', safeJsonStringify(deletedOrders));
      }
    } catch {}

    return true;
  } catch (error) {
    console.error('Failed to delete order:', error);
    throw error;
  }
};

// Interfaces for Reviews
export interface FirestoreReviewData {
  productId: string;
  productTitle: string;
  rating: number; // 1 to 5
  comment: string;
  userId: string;
  userName: string;
  userPhoto?: string;
  orderNumber?: string;
}

export interface SavedReview extends FirestoreReviewData {
  id: string;
  createdAt: any;
}

// Save Product / Store Review (Requires authenticated user)
export const saveProductReview = async (reviewData: FirestoreReviewData): Promise<SavedReview> => {
  if (!reviewData.userId) {
    throw new Error('User must be signed in with Google to post a review');
  }

  const reviewsRef = collection(db, 'reviews');
  const snapshot = await getDocs(reviewsRef);
  
  // If database was empty, seed all default reviews first so none are lost
  if (snapshot.empty) {
    for (const r of DEFAULT_REVIEWS) {
      const docRef = doc(db, 'reviews', r.id);
      await setDoc(docRef, r, { merge: true });
    }
  }

  const reviewRef = doc(collection(db, 'reviews'));
  const fullReview: SavedReview = {
    id: reviewRef.id,
    ...reviewData,
    createdAt: serverTimestamp(),
  };

  await setDoc(reviewRef, fullReview);
  return fullReview;
};

// Fetch reviews for a specific product
export const getProductReviews = async (productId: string): Promise<SavedReview[]> => {
  try {
    const reviewsRef = collection(db, 'reviews');
    const snapshot = await fetchWithTimeout(getDocs(reviewsRef));
    const reviews: SavedReview[] = [];
    
    snapshot.forEach((docSnap) => {
      reviews.push(docSnap.data() as SavedReview);
    });

    // Merge missing default reviews so default reviews are never lost
    const existingIds = new Set(reviews.map((r) => r.id));
    const missingDefaults = DEFAULT_REVIEWS.filter((dr) => !existingIds.has(dr.id));
    const combined = [...reviews, ...missingDefaults];

    // Strictly filter for matching product ID
    const matched = combined.filter((r) => r.productId === productId);

    // Sort descending by createdAt
    matched.sort((a, b) => {
      const timeA = a.createdAt?.toDate ? a.createdAt.toDate().getTime() : 0;
      const timeB = b.createdAt?.toDate ? b.createdAt.toDate().getTime() : 0;
      return timeB - timeA;
    });

    return matched;
  } catch (error) {
    console.warn('Using offline fallback for product reviews:', error);
    return DEFAULT_REVIEWS.filter((r) => r.productId === productId);
  }
};

// Fetch all reviews for homepage or admin dashboard
export const getAllReviews = async (): Promise<SavedReview[]> => {
  const deletedRevsLocal: string[] = JSON.parse(
    localStorage.getItem('maison_deleted_reviews') || '[]'
  );
  const deletedSet = new Set(deletedRevsLocal.map((id) => id.trim()));

  if (getAdminBearerToken()) {
    try {
      const res = await adminDbRequest<AdminDbListResponse<any>>({
        op: 'list',
        collection: 'reviews',
      });
      const reviews: SavedReview[] = [];
      for (const item of res.items || []) {
        const docId = String(item?.id || '').trim();
        if (!docId || deletedSet.has(docId)) continue;
        const createdAt =
          typeof item.createdAt === 'string' && item.createdAt.trim()
            ? item.createdAt.trim()
            : new Date().toISOString();
        reviews.push({ ...item, createdAt, id: docId } as SavedReview);
      }

      reviews.sort((a, b) => {
        const timeA = typeof a.createdAt === 'string' ? new Date(a.createdAt).getTime() : 0;
        const timeB = typeof b.createdAt === 'string' ? new Date(b.createdAt).getTime() : 0;
        return timeB - timeA;
      });

      try {
        localStorage.setItem('maison_reviews_cache', safeJsonStringify(reviews));
      } catch {}

      return reviews;
    } catch (error) {
      console.warn('Using offline fallback for admin reviews:', error);
      try {
        const cached = JSON.parse(localStorage.getItem('maison_reviews_cache') || '[]');
        if (Array.isArray(cached)) {
          return cached.filter((r: SavedReview) => !deletedSet.has(r.id));
        }
        return DEFAULT_REVIEWS.filter((r) => !deletedSet.has(r.id));
      } catch {
        return DEFAULT_REVIEWS.filter((r) => !deletedSet.has(r.id));
      }
    }
  }

  try {
    const deletedSnap = await fetchWithTimeout(getDocs(collection(db, 'deleted_reviews')));
    deletedSnap.forEach((d) => {
      deletedSet.add(d.id.trim());
    });
  } catch {}

  try {
    const reviewsRef = collection(db, 'reviews');
    const snapshot = await fetchWithTimeout(getDocs(reviewsRef));
    const reviews: SavedReview[] = [];

    snapshot.forEach((docSnap) => {
      if (!deletedSet.has(docSnap.id.trim())) {
        const data = docSnap.data();
        let createdAt = data?.createdAt;
        if (createdAt && typeof createdAt.toDate === 'function') {
          try { createdAt = createdAt.toDate().toISOString(); } catch { createdAt = new Date().toISOString(); }
        } else if (createdAt && typeof createdAt.seconds === 'number') {
          createdAt = new Date(createdAt.seconds * 1000).toISOString();
        } else if (!createdAt || typeof createdAt === 'object') {
          createdAt = new Date().toISOString();
        }
        reviews.push({ ...data, createdAt, id: docSnap.id } as SavedReview);
      }
    });

    reviews.sort((a, b) => {
      const timeA = typeof a.createdAt === 'string' ? new Date(a.createdAt).getTime() : 0;
      const timeB = typeof b.createdAt === 'string' ? new Date(b.createdAt).getTime() : 0;
      return timeB - timeA;
    });

    try {
      localStorage.setItem('maison_reviews_cache', safeJsonStringify(reviews));
    } catch {}

    return reviews;
  } catch (error) {
    console.warn('Using offline fallback for all reviews:', error);
    try {
      const cached = JSON.parse(localStorage.getItem('maison_reviews_cache') || '[]');
      if (Array.isArray(cached)) {
        return cached.filter((r: SavedReview) => !deletedSet.has(r.id));
      }
      return DEFAULT_REVIEWS.filter((r) => !deletedSet.has(r.id));
    } catch {
      return DEFAULT_REVIEWS.filter((r) => !deletedSet.has(r.id));
    }
  }
};

// Delete Review (Admin)
export const deleteReviewAdmin = async (
  reviewId: string,
  _allCurrentReviews?: SavedReview[]
): Promise<boolean> => {
  try {
    await adminDbRequest({
      op: 'delete',
      collection: 'reviews',
      id: reviewId,
    });

    try {
      const cached = JSON.parse(localStorage.getItem('maison_reviews_cache') || '[]');
      const updated = cached.filter((r: SavedReview) => r.id !== reviewId);
      localStorage.setItem('maison_reviews_cache', safeJsonStringify(updated));

      const deletedRevs: string[] = JSON.parse(localStorage.getItem('maison_deleted_reviews') || '[]');
      if (!deletedRevs.includes(reviewId)) {
        deletedRevs.push(reviewId);
        localStorage.setItem('maison_deleted_reviews', safeJsonStringify(deletedRevs));
      }
    } catch {}

    return true;
  } catch (error) {
    console.error('Failed to delete review:', error);
    throw error;
  }
};

// Update Review (Admin)
export const updateReviewAdmin = async (
  reviewId: string,
  updatedData: Partial<FirestoreReviewData>,
  _allCurrentReviews?: SavedReview[]
): Promise<boolean> => {
  try {
    await adminDbRequest({
      op: 'set',
      collection: 'reviews',
      id: reviewId,
      data: sanitizeForFirestore(updatedData),
      merge: true,
    });

    try {
      const cached = JSON.parse(localStorage.getItem('maison_reviews_cache') || '[]');
      const updated = cached.map((r: SavedReview) => (r.id === reviewId ? { ...r, ...updatedData } : r));
      localStorage.setItem('maison_reviews_cache', safeJsonStringify(updated));
    } catch {}

    return true;
  } catch (error) {
    console.error('Failed to update review:', error);
    throw error;
  }
};

export const addReviewAdmin = async (
  reviewData: Partial<FirestoreReviewData>,
  _allCurrentReviews?: SavedReview[]
): Promise<SavedReview> => {
  const payload = {
    productId: reviewData.productId || '',
    productTitle: reviewData.productTitle || '',
    rating: reviewData.rating || 5,
    comment: reviewData.comment || '',
    userId: reviewData.userId || 'admin-added',
    userName: reviewData.userName || 'عميل توزا',
    userPhoto: reviewData.userPhoto || '/images/philosophy_model.jpg',
    orderNumber: reviewData.orderNumber || 'TOUZA-VIP',
    createdAt: new Date().toISOString(),
  };

  const res = await adminDbRequest<AdminDbWriteResponse<SavedReview>>({
    op: 'add',
    collection: 'reviews',
    data: sanitizeForFirestore(payload),
  });

  const fullReview: SavedReview = {
    ...payload,
    id: res.id,
  };

  try {
    const cached = JSON.parse(localStorage.getItem('maison_reviews_cache') || '[]');
    cached.unshift(fullReview);
    localStorage.setItem('maison_reviews_cache', safeJsonStringify(cached));
  } catch {}

  return fullReview;
};

// Reset to Default Reviews (Admin)
export const resetDefaultReviewsAdmin = async (): Promise<SavedReview[]> => {
  try {
    const listRes = await adminDbRequest<AdminDbListResponse<any>>({
      op: 'list',
      collection: 'reviews',
    });
    const deletePromises = (listRes.items || [])
      .filter((item) => item && item.id)
      .map((item) =>
        adminDbRequest({
          op: 'delete',
          collection: 'reviews',
          id: String(item.id),
        })
      );
    await Promise.all(deletePromises);

    try {
      localStorage.removeItem('maison_deleted_reviews');
    } catch {}

    // Seed default reviews
    for (const r of DEFAULT_REVIEWS) {
      await adminDbRequest({
        op: 'set',
        collection: 'reviews',
        id: r.id,
        data: sanitizeForFirestore(r),
      });
    }

    try {
      localStorage.setItem('maison_reviews_cache', safeJsonStringify(DEFAULT_REVIEWS));
    } catch {}

    return DEFAULT_REVIEWS;
  } catch (error) {
    console.error('Failed to reset default reviews:', error);
    return DEFAULT_REVIEWS;
  }
};

/**
 * Real-time Reviews Listener for Homepage, Product Detail, and Admin Dashboard
 * Uses onSnapshot so any newly added, edited, or deleted reviews reflect immediately.
 */
export const subscribeToReviews = (
  callback: (reviews: SavedReview[]) => void
): (() => void) => {
  const deletedRevsLocal: string[] = JSON.parse(
    localStorage.getItem('maison_deleted_reviews') || '[]'
  );
  const deletedSet = new Set(deletedRevsLocal.map((id) => id.trim()));

  // Immediately serve cached reviews for instant rendering
  try {
    const cached = JSON.parse(localStorage.getItem('maison_reviews_cache') || '[]');
    if (Array.isArray(cached)) {
      callback(cached.filter((r: SavedReview) => !deletedSet.has(r.id)));
    }
  } catch {}

  try {
    const reviewsRef = collection(db, 'reviews');
    const unsubscribe = onSnapshot(
      reviewsRef,
      (snapshot) => {
        const reviews: SavedReview[] = [];
        snapshot.forEach((docSnap) => {
          if (!deletedSet.has(docSnap.id.trim())) {
            const data = docSnap.data();
            let createdAt = data?.createdAt;
            if (createdAt && typeof createdAt.toDate === 'function') {
              try { createdAt = createdAt.toDate().toISOString(); } catch { createdAt = new Date().toISOString(); }
            } else if (createdAt && typeof createdAt.seconds === 'number') {
              createdAt = new Date(createdAt.seconds * 1000).toISOString();
            } else if (!createdAt || typeof createdAt === 'object') {
              createdAt = new Date().toISOString();
            }
            reviews.push({ ...data, createdAt, id: docSnap.id } as SavedReview);
          }
        });

        reviews.sort((a, b) => {
          const timeA = typeof a.createdAt === 'string' ? new Date(a.createdAt).getTime() : 0;
          const timeB = typeof b.createdAt === 'string' ? new Date(b.createdAt).getTime() : 0;
          return timeB - timeA;
        });

        try {
          localStorage.setItem('maison_reviews_cache', safeJsonStringify(reviews));
        } catch {}

        callback(reviews);
      },
      (err) => {
        console.warn('Realtime reviews listener notice:', err);
      }
    );
    return unsubscribe;
  } catch (error) {
    console.warn('Could not initialize realtime reviews listener:', error);
    return () => {};
  }
};

/**
 * Real-time Product Reviews Listener for a specific product
 */
export const subscribeToProductReviews = (
  productId: string,
  callback: (reviews: SavedReview[]) => void
): (() => void) => {
  return subscribeToReviews((allReviews) => {
    const matched = allReviews.filter((r) => r.productId === productId);
    callback(matched);
  });
};

// ==========================================
// CATEGORY FIRESTORE FUNCTIONS
// ==========================================

const fetchCategoriesFastFromServer = async (timeoutMs = 10000): Promise<Category[] | null> => {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return null;
  }
  try {
    const restCategories = await fetchCollectionViaRest('categories', timeoutMs);
    if (!restCategories) return null;

    const list: Category[] = restCategories
      .filter((item) => item && item.id)
      .map((item) => {
        const cData = item.data as Category;
        return {
          id: item.id,
          ...cData,
          imageUrl: ensureAutoOptimizedCloudinaryUrl(cData.imageUrl),
        } as Category;
      });

    if (list.length > 0) {
      try {
        localStorage.setItem('maison_categories', safeJsonStringify(list));
      } catch {}
      return list;
    }
    return [];
  } catch {
    return null;
  }
};

export const getAllCategories = async (): Promise<Category[]> => {
  try {
    // Fast-path: direct HTTPS REST runQuery avoids WebChannel / stale IndexedDB cache delay
    const fastCategories = await fetchCategoriesFastFromServer(10000);
    if (fastCategories && fastCategories.length > 0) {
      return fastCategories;
    }

    const catsRef = collection(db, 'categories');
    const snapshot = await fetchCollectionServerFirst(catsRef, 8000);
    const categories: Category[] = [];

    snapshot.forEach((docSnap) => {
      const cData = docSnap.data() as Category;
      categories.push({
        id: docSnap.id,
        ...cData,
        imageUrl: ensureAutoOptimizedCloudinaryUrl(cData.imageUrl),
      } as Category);
    });

    if (categories.length > 0) {
      try {
        localStorage.setItem('maison_categories', safeJsonStringify(categories));
      } catch {}
      return categories;
    }

    const defaultCats = DEFAULT_CATEGORIES.map((c) => ({
      ...c,
      imageUrl: ensureAutoOptimizedCloudinaryUrl(c.imageUrl),
    }));
    for (const cat of defaultCats) {
      setDoc(doc(db, 'categories', cat.id), sanitizeForFirestore(cat), { merge: true }).catch(() => {});
    }
    return defaultCats;
  } catch (error) {
    console.warn('Using offline fallback for categories:', error);
    try {
      const saved = localStorage.getItem('maison_categories');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed.map((c: Category) => ({
            ...c,
            imageUrl: ensureAutoOptimizedCloudinaryUrl(c.imageUrl),
          }));
        }
      }
    } catch {}
    return DEFAULT_CATEGORIES.map((c) => ({
      ...c,
      imageUrl: ensureAutoOptimizedCloudinaryUrl(c.imageUrl),
    }));
  }
};

export const notifyStoreStateChanged = (type: 'products' | 'categories' | 'settings' | 'promos', data?: any) => {
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('touza_store_sync', { detail: { type, data } }));
      if (typeof BroadcastChannel !== 'undefined') {
        const bc = new BroadcastChannel('touza_store_channel');
        bc.postMessage({ type, data, timestamp: Date.now() });
        bc.close();
      }
    }
  } catch {}
};

export const subscribeToCategories = (
  callback: (categories: Category[]) => void
): (() => void) => {
  let isActive = true;

  // Immediate REST fast-fetch so newly created categories appear instantaneously even before WebChannel connects
  fetchCategoriesFastFromServer(10000)
    .then((fresh) => {
      if (isActive && fresh && fresh.length > 0) {
        callback(fresh);
      }
    })
    .catch(() => {});

  try {
    const catsRef = collection(db, 'categories');
    const unsubscribe = onSnapshot(
      catsRef,
      (snapshot) => {
        if (!isActive) return;
        const firestoreCats: Category[] = [];
        if (!snapshot.empty) {
          snapshot.forEach((docSnap) => {
            const cData = docSnap.data() as Category;
            firestoreCats.push({
              id: docSnap.id,
              ...cData,
              imageUrl: ensureAutoOptimizedCloudinaryUrl(cData.imageUrl),
            } as Category);
          });
        }

        if (firestoreCats.length > 0) {
          try {
            localStorage.setItem('maison_categories', safeJsonStringify(firestoreCats));
          } catch {}
          callback(firestoreCats);
        } else if (!snapshot.metadata?.fromCache) {
          // Only seed default category if confirmed empty from server
          const defaultCats = DEFAULT_CATEGORIES.map((c) => ({
            ...c,
            imageUrl: ensureAutoOptimizedCloudinaryUrl(c.imageUrl),
          }));
          for (const cat of defaultCats) {
            setDoc(doc(db, 'categories', cat.id), sanitizeForFirestore(cat), { merge: true }).catch(() => {});
          }
          try {
            localStorage.setItem('maison_categories', safeJsonStringify(defaultCats));
          } catch {}
          callback(defaultCats);
        }
      },
      (err) => {
        console.warn('Realtime categories listener notice:', err);
      }
    );
    return () => {
      isActive = false;
      unsubscribe();
    };
  } catch (error) {
    console.warn('Could not initialize realtime categories listener:', error);
    return () => {
      isActive = false;
    };
  }
};

export const saveCategoryAdmin = async (
  categoryData: Omit<Category, 'id'>,
  currentCategories: Category[] = []
): Promise<Category[]> => {
  const slug = (categoryData.nameEn || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-');
  const newCatId = 'cat-' + (slug && slug !== '-' ? slug : Date.now());
  const sanitizedCatData = {
    ...categoryData,
    imageUrl: ensureAutoOptimizedCloudinaryUrl(categoryData.imageUrl),
  };
  const newCat: Category = {
    id: newCatId,
    ...sanitizedCatData,
  };

  const updatedList = [newCat, ...currentCategories.filter((c) => c.id !== newCatId)];
  try {
    localStorage.setItem('maison_categories', safeJsonStringify(updatedList));
  } catch {}

  try {
    await adminDbRequest({
      op: 'set',
      collection: 'categories',
      id: newCatId,
      data: sanitizeForFirestore(newCat),
      merge: true,
    });
  } catch (error) {
    console.error('Failed to save category in Firestore:', error);
    throw error;
  }

  notifyStoreStateChanged('categories', updatedList);

  return updatedList;
};

export const updateCategoryAdmin = async (
  categoryId: string,
  updatedData: Partial<Category>,
  currentCategories: Category[] = []
): Promise<Category[]> => {
  const sanitizedUpdatedData = {
    ...updatedData,
    ...(updatedData.imageUrl ? { imageUrl: ensureAutoOptimizedCloudinaryUrl(updatedData.imageUrl) } : {}),
  };
  const updatedList = currentCategories.map((c) =>
    c.id === categoryId ? { ...c, ...sanitizedUpdatedData } : c
  );
  try {
    localStorage.setItem('maison_categories', safeJsonStringify(updatedList));
  } catch {}

  try {
    await adminDbRequest({
      op: 'set',
      collection: 'categories',
      id: categoryId,
      data: sanitizeForFirestore(sanitizedUpdatedData),
      merge: true,
    });
  } catch (error) {
    console.error('Failed to update category in Firestore:', error);
    throw error;
  }

  notifyStoreStateChanged('categories', updatedList);

  return updatedList;
};

export const deleteCategoryAdmin = async (
  categoryId: string,
  currentCategories: Category[] = []
): Promise<Category[]> => {
  const updatedList = currentCategories.filter((c) => c.id !== categoryId);
  try {
    localStorage.setItem('maison_categories', safeJsonStringify(updatedList));
  } catch {}

  try {
    await adminDbRequest({
      op: 'delete',
      collection: 'categories',
      id: categoryId,
    });
  } catch (error) {
    console.error('Failed to delete category from Firestore:', error);
    throw error;
  }

  notifyStoreStateChanged('categories', updatedList);

  return updatedList;
};

export const resetDefaultCategoriesAdmin = async (): Promise<Category[]> => {
  try {
    const listRes = await adminDbRequest<AdminDbListResponse<any>>({
      op: 'list',
      collection: 'categories',
    });
    const deletePromises = (listRes.items || [])
      .filter((item) => item && item.id)
      .map((item) =>
        adminDbRequest({
          op: 'delete',
          collection: 'categories',
          id: String(item.id),
        })
      );
    await Promise.all(deletePromises);

    const defaultCats = DEFAULT_CATEGORIES.map((c) => ({
      ...c,
      imageUrl: ensureAutoOptimizedCloudinaryUrl(c.imageUrl),
    }));

    for (const c of defaultCats) {
      await adminDbRequest({
        op: 'set',
        collection: 'categories',
        id: c.id,
        data: sanitizeForFirestore(c),
        merge: true,
      });
    }
    try {
      localStorage.setItem('maison_categories', safeJsonStringify(defaultCats));
    } catch {}
    notifyStoreStateChanged('categories', defaultCats);
    return defaultCats;
  } catch (error) {
    console.error('Failed to reset default categories:', error);
    try {
      localStorage.setItem('maison_categories', safeJsonStringify(DEFAULT_CATEGORIES));
    } catch {}
    return DEFAULT_CATEGORIES;
  }
};

// ==========================================
// NEWSLETTER SUBSCRIBERS & BROADCAST SERVICES
// ==========================================

export interface NewsletterSubscriber {
  id: string;
  email: string;
  subscribedAt: string;
  status: 'active' | 'unsubscribed';
  source: string;
}

export interface NewsletterCampaign {
  id: string;
  title: string;
  previewText?: string;
  content: string;
  promoCode?: string;
  recipientCount: number;
  sentAt: string;
  status: string;
}

export const addNewsletterSubscriber = async (
  email: string,
  source: string = 'الموقع الإلكتروني'
): Promise<NewsletterSubscriber> => {
  const cleanEmail = email.trim().toLowerCase();
  const docId = cleanEmail.replace(/[^a-z0-9]/g, '_');
  const subscriberDocRef = doc(db, 'subscribers', docId);
  
  const subscriberData: NewsletterSubscriber = {
    id: docId,
    email: cleanEmail,
    subscribedAt: new Date().toISOString(),
    status: 'active',
    source: source || 'الموقع الإلكتروني',
  };

  try {
    await setDoc(subscriberDocRef, subscriberData, { merge: true });
  } catch (err) {
    console.warn('Could not save subscriber to Firestore, saving locally:', err);
  }

  try {
    const existing = JSON.parse(localStorage.getItem('maison_subscribers') || '[]');
    if (!existing.some((s: any) => s.email === cleanEmail)) {
      existing.unshift(subscriberData);
      localStorage.setItem('maison_subscribers', safeJsonStringify(existing));
    }
  } catch (e) {
    console.error(e);
  }

  return subscriberData;
};

export const getNewsletterSubscribers = async (): Promise<NewsletterSubscriber[]> => {
  const isInitialized = localStorage.getItem('maison_subscribers_init');
  const localSubscribers: NewsletterSubscriber[] = JSON.parse(
    localStorage.getItem('maison_subscribers') || '[]'
  );
  const deletedEmailsLocal: string[] = JSON.parse(
    localStorage.getItem('maison_deleted_subscribers') || '[]'
  );
  const deletedSet = new Set(deletedEmailsLocal.map((e) => e.trim().toLowerCase()));

  try {
    const res = await adminDbRequest<AdminDbListResponse<any>>({
      op: 'list',
      collection: 'subscribers',
    });

    const firestoreList: NewsletterSubscriber[] = (res.items || []).map(
      (item) => ({ ...item, id: item.id } as NewsletterSubscriber)
    );

    const emailMap = new Map<string, NewsletterSubscriber>();
    [...firestoreList, ...localSubscribers].forEach((sub) => {
      if (sub && sub.email) {
        const key = sub.email.trim().toLowerCase();
        if (!deletedSet.has(key) && !emailMap.has(key)) {
          emailMap.set(key, sub);
        }
      }
    });

    const result = Array.from(emailMap.values());
    result.sort((a, b) => (b.subscribedAt || '').localeCompare(a.subscribedAt || ''));

    // Always sync cleaned active list to local storage
    localStorage.setItem('maison_subscribers', safeJsonStringify(result));
    localStorage.setItem('maison_subscribers_init', 'true');

    return result;
  } catch (err) {
    console.warn('Failed to load subscribers from admin API:', err);
  }

  if (!isInitialized && localSubscribers.length === 0) {
    const demoSubscribers: NewsletterSubscriber[] = [
      { id: 'sub_1', email: 'vip.client@luxuryfashion.eg', subscribedAt: new Date(Date.now() - 86400000 * 2).toISOString(), status: 'active', source: 'الموقع الإلكتروني' },
      { id: 'sub_2', email: 'yasmin.almasri@gmail.com', subscribedAt: new Date(Date.now() - 86400000 * 5).toISOString(), source: 'إعلان فيسبوك', status: 'active' },
      { id: 'sub_3', email: 'nour.hassan@yahoo.com', subscribedAt: new Date(Date.now() - 86400000 * 10).toISOString(), source: 'الموقع الإلكتروني', status: 'active' },
    ];
    const filteredDemo = demoSubscribers.filter((s) => !deletedSet.has(s.email.toLowerCase()));
    localStorage.setItem('maison_subscribers', safeJsonStringify(filteredDemo));
    localStorage.setItem('maison_subscribers_init', 'true');
    return filteredDemo;
  }

  const activeLocal = localSubscribers.filter((s) => s && s.email && !deletedSet.has(s.email.trim().toLowerCase()));
  localStorage.setItem('maison_subscribers', safeJsonStringify(activeLocal));
  return activeLocal;
};

/**
 * Real-time Newsletter Subscribers Listener for Admin Dashboard (backed by POST /api/admin/db polling)
 */
export const subscribeToNewsletterSubscribers = (
  callback: (subscribers: NewsletterSubscriber[]) => void
): (() => void) => {
  let isActive = true;
  let inFlight = false;

  const pollSubscribers = async () => {
    if (!isActive || inFlight || !getAdminBearerToken()) return;
    inFlight = true;
    try {
      const list = await getNewsletterSubscribers();
      if (isActive) {
        callback(list);
      }
    } catch (err) {
      console.warn('Admin subscribers sync error:', err);
    } finally {
      inFlight = false;
    }
  };

  void pollSubscribers();

  const intervalId = typeof window !== 'undefined'
    ? window.setInterval(() => {
        if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
          void pollSubscribers();
        }
      }, 15000)
    : undefined;

  const handleFocus = () => {
    void pollSubscribers();
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('focus', handleFocus);
  }

  return () => {
    isActive = false;
    if (intervalId !== undefined && typeof window !== 'undefined') {
      window.clearInterval(intervalId);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', handleFocus);
    }
  };
};

export const deleteNewsletterSubscriberAdmin = async (
  idOrEmail: string,
  targetEmail?: string
): Promise<boolean> => {
  const cleanEmail = (targetEmail || idOrEmail).trim().toLowerCase();
  const emailDocId = cleanEmail.replace(/[^a-z0-9]/g, '_');

  // 1. Mark in localStorage deleted_subscribers & prune maison_subscribers
  try {
    localStorage.setItem('maison_subscribers_init', 'true');
    const deletedList: string[] = JSON.parse(
      localStorage.getItem('maison_deleted_subscribers') || '[]'
    );
    if (!deletedList.includes(cleanEmail)) {
      deletedList.push(cleanEmail);
      localStorage.setItem('maison_deleted_subscribers', safeJsonStringify(deletedList));
    }

    const existing: NewsletterSubscriber[] = JSON.parse(
      localStorage.getItem('maison_subscribers') || '[]'
    );
    const updated = existing.filter((s) => {
      if (!s || !s.email) return false;
      const sEmail = s.email.trim().toLowerCase();
      return (
        s.id !== idOrEmail &&
        s.id !== emailDocId &&
        sEmail !== cleanEmail
      );
    });
    localStorage.setItem('maison_subscribers', safeJsonStringify(updated));
  } catch (e) {
    console.error('Error updating localStorage on delete:', e);
  }

  // 2. Delete matching subscriber documents via POST /api/admin/db
  try {
    const idsToDelete = new Set<string>();
    const isSafeDocId = (val: string) =>
      typeof val === 'string' && val.length > 0 && val.length <= 128 && !val.includes('/') && val !== '.' && val !== '..';

    if (isSafeDocId(idOrEmail)) {
      idsToDelete.add(idOrEmail);
    }
    if (isSafeDocId(emailDocId)) {
      idsToDelete.add(emailDocId);
    }

    if (cleanEmail.includes('@')) {
      const matched = await adminDbRequest<AdminDbListResponse<any>>({
        op: 'list',
        collection: 'subscribers',
        where: { field: 'email', op: '==', value: cleanEmail },
      }).catch(() => ({ ok: true as const, items: [] }));

      for (const item of matched.items || []) {
        if (item && typeof item.id === 'string' && isSafeDocId(item.id)) {
          idsToDelete.add(item.id);
        }
      }
    }

    await Promise.all(
      Array.from(idsToDelete).map((docId) =>
        adminDbRequest({
          op: 'delete',
          collection: 'subscribers',
          id: docId,
        }).catch(() => {})
      )
    );
  } catch (e) {
    console.warn('Could not complete subscriber deletion:', e);
    throw e;
  }

  return true;
};

export const saveNewsletterCampaignAdmin = async (
  title: string,
  content: string,
  recipientCount: number,
  previewText?: string,
  promoCode?: string
): Promise<NewsletterCampaign> => {
  const payload = {
    title,
    previewText: previewText || '',
    content,
    promoCode: promoCode || '',
    recipientCount,
    sentAt: new Date().toISOString(),
    status: 'تم الإرسال بنجاح',
  };

  let campaignId = `camp_${Date.now()}`;
  try {
    const res = await adminDbRequest<AdminDbWriteResponse<NewsletterCampaign>>({
      op: 'add',
      collection: 'newsletterCampaigns',
      data: sanitizeForFirestore(payload),
    });
    if (res && res.id) {
      campaignId = res.id;
    }
  } catch (err) {
    console.warn('Could not save campaign via admin API:', err);
  }

  const campaignData: NewsletterCampaign = {
    id: campaignId,
    ...payload,
  };

  try {
    const existing = JSON.parse(localStorage.getItem('maison_campaigns') || '[]');
    existing.unshift(campaignData);
    localStorage.setItem('maison_campaigns', safeJsonStringify(existing));
  } catch (e) {
    console.error(e);
  }

  return campaignData;
};

export const getNewsletterCampaignsAdmin = async (): Promise<NewsletterCampaign[]> => {
  const localCampaigns: NewsletterCampaign[] = JSON.parse(
    localStorage.getItem('maison_campaigns') || '[]'
  );

  try {
    const res = await adminDbRequest<AdminDbListResponse<any>>({
      op: 'list',
      collection: 'newsletterCampaigns',
    });
    const firestoreList: NewsletterCampaign[] = (res.items || []).map(
      (item) => ({ ...item, id: item.id } as NewsletterCampaign)
    );
    firestoreList.sort((a, b) => (b.sentAt || '').localeCompare(a.sentAt || ''));
    localStorage.setItem('maison_campaigns', safeJsonStringify(firestoreList));
    return firestoreList;
  } catch (err) {
    console.warn('Failed to load campaigns from admin API:', err);
  }

  return localCampaigns;
};

/**
 * Real-time Newsletter Campaigns Listener for Admin Dashboard (backed by POST /api/admin/db polling)
 */
export const subscribeToNewsletterCampaigns = (
  callback: (campaigns: NewsletterCampaign[]) => void
): (() => void) => {
  try {
    const local = localStorage.getItem('maison_campaigns');
    if (local) {
      callback(JSON.parse(local));
    }
  } catch {}

  let isActive = true;
  let inFlight = false;

  const pollCampaigns = async () => {
    if (!isActive || inFlight || !getAdminBearerToken()) return;
    inFlight = true;
    try {
      const list = await getNewsletterCampaignsAdmin();
      if (isActive) {
        callback(list);
      }
    } catch (err) {
      console.warn('Admin campaigns sync notice:', err);
    } finally {
      inFlight = false;
    }
  };

  void pollCampaigns();

  const intervalId = typeof window !== 'undefined'
    ? window.setInterval(() => {
        if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
          void pollCampaigns();
        }
      }, 15000)
    : undefined;

  const handleFocus = () => {
    void pollCampaigns();
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('focus', handleFocus);
  }

  return () => {
    isActive = false;
    if (intervalId !== undefined && typeof window !== 'undefined') {
      window.clearInterval(intervalId);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', handleFocus);
    }
  };
};

// ==========================================
// ==========================================
// PRODUCTS FIRESTORE PERSISTENCE
// ==========================================

export const isBannedProductId = (id?: string): boolean => {
  if (!id) return true;
  const clean = id.trim();
  // Only allow newly created admin products
  if (clean.startsWith('prod-item-') || clean.startsWith('tz-')) {
    return false;
  }
  // All other mock/demo/legacy product templates are permanently banned
  return true;
};

const DEFAULT_FALLBACK_PRODUCT_IMAGE = '';

const getProductTimestamp = (p: Product): number => {
  if (typeof p.createdAt === 'number' && !Number.isNaN(p.createdAt)) return p.createdAt;
  if (typeof p.createdAt === 'string') {
    const parsed = Date.parse(p.createdAt);
    if (!Number.isNaN(parsed)) return parsed;
  }
  if (p.id) {
    const match = p.id.match(/(?:prod-item-|tz-)(\d{10,15})/);
    if (match && match[1]) {
      const ts = Number(match[1]);
      if (!Number.isNaN(ts)) return ts;
    }
  }
  if (typeof p.updatedAt === 'number' && !Number.isNaN(p.updatedAt)) return p.updatedAt;
  return 0;
};

export const sortProductsNewestFirst = (list: Product[]): Product[] => {
  return [...list].sort((a, b) => getProductTimestamp(b) - getProductTimestamp(a));
};

const sanitizeProduct = (p: Product): Product => {
  if (!p) return p;
  const rawImages = Array.isArray(p.images) ? p.images : ((p as any).imageUrl ? [(p as any).imageUrl] : []);
  const images = rawImages
    .filter((img) => img && typeof img === 'string' && img.trim() !== '')
    .map((img) => ensureAutoOptimizedCloudinaryUrl(img.trim()));

  const colors = (p.colors || []).map((c) => ({
    ...c,
    imageUrl: (c.imageUrl && typeof c.imageUrl === 'string' && c.imageUrl.trim() !== '')
      ? ensureAutoOptimizedCloudinaryUrl(c.imageUrl.trim())
      : images[0] || '',
    sizes: Array.isArray(c.sizes) ? c.sizes : undefined,
  }));

  const resolvedCreatedAt = getProductTimestamp(p) || Date.now();

  return {
    ...p,
    createdAt: p.createdAt ?? resolvedCreatedAt,
    showOnHome: typeof p.showOnHome === 'boolean' ? p.showOnHome : true,
    images,
    colors: colors.length > 0 ? colors : [{ name: 'Default', nameAr: 'افتراضي', hex: '#111111', imageUrl: images[0] || '' }],
    sizes: Array.isArray(p.sizes) ? p.sizes : [],
  };
};

const readLocalDeletedProductIds = (): Set<string> => {
  try {
    const raw = JSON.parse(localStorage.getItem('maison_deleted_products') || '[]');
    if (Array.isArray(raw)) {
      return new Set<string>(raw.map((id) => String(id).trim()).filter(Boolean));
    }
  } catch {}
  return new Set<string>();
};

const decodeFirestoreValue = (val: any): any => {
  if (!val || typeof val !== 'object') return undefined;
  if ('stringValue' in val) return val.stringValue;
  if ('booleanValue' in val) return val.booleanValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('nullValue' in val) return null;
  if ('timestampValue' in val) return val.timestampValue;
  if ('arrayValue' in val) {
    const vals = val.arrayValue?.values;
    return Array.isArray(vals) ? vals.map(decodeFirestoreValue) : [];
  }
  if ('mapValue' in val) {
    const fields = val.mapValue?.fields || {};
    const obj: Record<string, any> = {};
    for (const k of Object.keys(fields)) {
      obj[k] = decodeFirestoreValue(fields[k]);
    }
    return obj;
  }
  return undefined;
};

const fetchCollectionViaRest = async (
  collectionId: string,
  timeoutMs = 5000
): Promise<Array<{ id: string; data: Record<string, any> }> | null> => {
  try {
    const projectId = resolvedFirebaseConfig.projectId;
    const databaseId = resolvedFirebaseConfig.firestoreDatabaseId || '(default)';
    const apiKey = resolvedFirebaseConfig.apiKey;
    if (!projectId || !apiKey) return null;

    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents:runQuery?key=${encodeURIComponent(apiKey)}`;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      signal: controller?.signal,
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId }],
        },
      }),
    });

    if (timer) clearTimeout(timer);
    if (!res.ok) return null;

    const rows = await res.json();
    if (!Array.isArray(rows)) return null;

    const docs: Array<{ id: string; data: Record<string, any> }> = [];
    for (const row of rows) {
      if (!row || !row.document || !row.document.name) continue;
      const parts = String(row.document.name).split('/');
      const id = parts[parts.length - 1];
      const fields = row.document.fields || {};
      const data: Record<string, any> = {};
      for (const k of Object.keys(fields)) {
        data[k] = decodeFirestoreValue(fields[k]);
      }
      docs.push({ id, data });
    }
    return docs;
  } catch {
    return null;
  }
};

const fetchProductsFastFromServer = async (timeoutMs = 10000): Promise<Product[] | null> => {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return null;
  }
  try {
    const [restProducts, restDeleted] = await Promise.all([
      fetchCollectionViaRest('products', timeoutMs),
      fetchCollectionViaRest('deleted_products', 6000),
    ]);

    if (!restProducts) return null;

    const deletedSet = readLocalDeletedProductIds();
    if (restDeleted) {
      restDeleted.forEach((d) => deletedSet.add(d.id.trim()));
    }

    const list: Product[] = [];
    for (const item of restProducts) {
      if (isBannedProductId(item.id)) {
        deleteDoc(doc(db, 'products', item.id)).catch(() => {});
        continue;
      }
      if (!deletedSet.has(item.id.trim())) {
        list.push(sanitizeProduct({ id: item.id, ...item.data } as Product));
      }
    }

    const sorted = sortProductsNewestFirst(list);
    try {
      localStorage.setItem('maison_products', safeJsonStringify(sorted));
    } catch {}
    return sorted;
  } catch {
    return null;
  }
};

const fetchCollectionServerFirst = async (colRef: ReturnType<typeof collection>, timeoutMs = 8000) => {
  try {
    return await fetchWithTimeout(getDocsFromServer(colRef), timeoutMs);
  } catch {
    return await fetchWithTimeout(getDocs(colRef), timeoutMs);
  }
};

export const getAllProductsAdmin = async (): Promise<Product[]> => {
  const readCachedProducts = (): Product[] => {
    try {
      const saved = localStorage.getItem('maison_products');
      if (saved !== null) {
        const parsed: Product[] = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          return sortProductsNewestFirst(
            parsed.filter((p) => p && !isBannedProductId(p.id)).map(sanitizeProduct)
          );
        }
      }
    } catch {}
    return [];
  };

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return readCachedProducts();
  }

  try {
    // Fast-path: direct HTTPS REST runQuery avoids WebChannel cold-start latency on mobile & Safari
    const fastProducts = await fetchProductsFastFromServer(10000);
    if (fastProducts !== null) {
      return fastProducts;
    }

    const deletedSet = readLocalDeletedProductIds();
    const productsRef = collection(db, 'products');
    const deletedRef = collection(db, 'deleted_products');

    const [snapshot, dSnap] = await Promise.all([
      fetchCollectionServerFirst(productsRef, 12000),
      fetchCollectionServerFirst(deletedRef, 6000).catch(() => null),
    ]);

    if (dSnap) {
      dSnap.forEach((d) => deletedSet.add(d.id.trim()));
    }

    if (!snapshot.empty) {
      const firestoreProducts: Product[] = [];
      snapshot.forEach((docSnap) => {
        if (isBannedProductId(docSnap.id)) {
          deleteDoc(doc(db, 'products', docSnap.id)).catch(() => {});
          return;
        }
        if (!deletedSet.has(docSnap.id.trim())) {
          const data = docSnap.data();
          firestoreProducts.push(sanitizeProduct({ id: docSnap.id, ...data } as Product));
        }
      });

      const sorted = sortProductsNewestFirst(firestoreProducts);
      try {
        localStorage.setItem('maison_products', safeJsonStringify(sorted));
      } catch {}
      return sorted;
    }

    // If Firestore is empty, store is clean / deleted. DO NOT reseed automatically.
    try {
      localStorage.setItem('maison_products', safeJsonStringify([]));
    } catch {}
    return [];
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    const isTransientOfflineOrTimeout =
      errMsg.includes('timed out') ||
      errMsg.includes('offline') ||
      errMsg.includes('unavailable') ||
      errMsg.includes('Failed to fetch') ||
      errMsg.includes('NetworkError');

    if (isTransientOfflineOrTimeout) {
      console.warn('Products sync temporarily timed out or offline; serving cached catalog.');
    } else {
      handleFirestoreError(error, OperationType.LIST, 'products', false);
    }
    return readCachedProducts();
  }
};

export const subscribeToProducts = (
  callback: (products: Product[]) => void
): (() => void) => {
  let isActive = true;
  const deletedSet = readLocalDeletedProductIds();
  let latestRawDocs: Array<{ id: string; data: any }> | null = null;
  let hasServerSnapshot = false;

  const emitProducts = (rawDocs: Array<{ id: string; data: any }>) => {
    if (!isActive) return;
    const localDeleted = readLocalDeletedProductIds();
    const firestoreProducts: Product[] = [];

    for (const item of rawDocs) {
      if (isBannedProductId(item.id)) {
        deleteDoc(doc(db, 'products', item.id)).catch(() => {});
        continue;
      }
      const cleanId = item.id.trim();
      if (!deletedSet.has(cleanId) && !localDeleted.has(cleanId)) {
        firestoreProducts.push(sanitizeProduct({ id: item.id, ...item.data } as Product));
      }
    }

    const sorted = sortProductsNewestFirst(firestoreProducts);
    try {
      localStorage.setItem('maison_products', safeJsonStringify(sorted));
    } catch {}
    callback(sorted);
  };

  try {
    const productsRef = collection(db, 'products');
    const deletedRef = collection(db, 'deleted_products');

    // Keep deleted_products tombstones synced in memory asynchronously so product snapshots process in 0ms with zero awaits
    const unsubscribeDeleted = onSnapshot(
      deletedRef,
      (dSnap) => {
        if (!isActive) return;
        let changed = false;
        const freshRemoteIds = new Set<string>();
        dSnap.forEach((d) => {
          const cleanId = d.id.trim();
          freshRemoteIds.add(cleanId);
          if (!deletedSet.has(cleanId)) {
            deletedSet.add(cleanId);
            changed = true;
          }
        });
        // If a previously deleted product was re-added and removed from deleted_products, un-delete it
        deletedSet.forEach((id) => {
          if (!freshRemoteIds.has(id) && !readLocalDeletedProductIds().has(id)) {
            deletedSet.delete(id);
            changed = true;
          }
        });
        if (changed && latestRawDocs) {
          emitProducts(latestRawDocs);
        }
      },
      () => {}
    );

    const unsubscribeProducts = onSnapshot(
      productsRef,
      (snapshot) => {
        if (!isActive) return;
        if (snapshot.metadata.fromCache && snapshot.empty && !hasServerSnapshot) {
          // Wait for server response before treating an uncached cold start as empty
          return;
        }
        if (!snapshot.metadata.fromCache) {
          hasServerSnapshot = true;
        }
        const docs: Array<{ id: string; data: any }> = [];
        snapshot.forEach((docSnap) => {
          docs.push({ id: docSnap.id, data: docSnap.data() });
        });
        latestRawDocs = docs;
        emitProducts(docs);
      },
      (err) => {
        console.warn('Realtime products listener error:', err);
      }
    );

    // Ultra-fast parallel HTTPS REST fetch delivers products even on iOS Safari cold boot
    fetchProductsFastFromServer(10000)
      .then((fastList) => {
        if (!isActive || hasServerSnapshot || fastList === null) return;
        hasServerSnapshot = true;
        callback(fastList);
      })
      .catch(() => {});

    // Backup SDK server read in case REST is blocked
    fetchWithTimeout(getDocsFromServer(productsRef), 12000)
      .then((serverSnap) => {
        if (!isActive || hasServerSnapshot) return;
        hasServerSnapshot = true;
        const docs: Array<{ id: string; data: any }> = [];
        serverSnap.forEach((docSnap) => {
          docs.push({ id: docSnap.id, data: docSnap.data() });
        });
        latestRawDocs = docs;
        emitProducts(docs);
      })
      .catch(() => {});

    return () => {
      isActive = false;
      unsubscribeProducts();
      unsubscribeDeleted();
    };
  } catch (error) {
    console.warn('Could not initialize realtime products listener:', error);
    return () => {};
  }
};

/**
 * Read-only helper to fetch raw products directly from Firestore for backup export.
 * Does not modify or delete any database records.
 */
export const exportFirestoreProductsBackup = async (): Promise<{
  exportedAt: string;
  totalProducts: number;
  products: any[];
}> => {
  const res = await adminDbRequest<AdminDbListResponse<any>>({
    op: 'list',
    collection: 'products',
  });
  const rawProducts: any[] = [];
  for (const item of res.items || []) {
    if (item && item.id && !isBannedProductId(String(item.id))) {
      rawProducts.push({ ...item, id: String(item.id) });
    }
  }

  return {
    exportedAt: new Date().toISOString(),
    totalProducts: rawProducts.length,
    products: rawProducts,
  };
};

export const syncAllProductsToFirestore = async (
  productsToSync: Product[] = []
): Promise<{ success: boolean; count: number }> => {
  try {
    let listToUpload = productsToSync;
    if (!listToUpload || listToUpload.length === 0) {
      try {
        const saved = localStorage.getItem('maison_products');
        if (saved !== null) {
          const parsed = JSON.parse(saved);
          if (Array.isArray(parsed)) {
            listToUpload = parsed;
          }
        }
      } catch {}
    }

    const deletedList: string[] = JSON.parse(localStorage.getItem('maison_deleted_products') || '[]');
    const deletedSet = new Set(deletedList);

    // Filter out banned and deleted products
    listToUpload = (listToUpload || []).filter((p) => !deletedSet.has(p.id) && !isBannedProductId(p.id));

    const batchPromises = listToUpload.map((prod) => {
      const sanitized = sanitizeProduct(prod);
      return adminDbRequest({
        op: 'set',
        collection: 'products',
        id: sanitized.id,
        data: sanitizeForFirestore(sanitized),
        merge: true,
      });
    });
    await Promise.all(batchPromises);

    try {
      localStorage.setItem('maison_products', safeJsonStringify(listToUpload.map(sanitizeProduct)));
    } catch {}

    return { success: true, count: listToUpload.length };
  } catch (err) {
    console.error('Failed to sync all products to Firestore:', err);
    throw err;
  }
};

export const saveProductAdmin = async (
  productData: Product,
  currentProducts: Product[] = []
): Promise<Product[]> => {
  const now = Date.now();
  const sanitized = sanitizeProduct({
    ...productData,
    createdAt: productData.createdAt || now,
    updatedAt: now,
    showOnHome: typeof productData.showOnHome === 'boolean' ? productData.showOnHome : true,
  });
  const payload = sanitizeForFirestore(sanitized);

  // 1. Update local deleted cache immediately so the product is never filtered out locally
  try {
    const deletedList: string[] = JSON.parse(localStorage.getItem('maison_deleted_products') || '[]');
    if (deletedList.includes(sanitized.id)) {
      const filteredDeleted = deletedList.filter((id) => id !== sanitized.id);
      localStorage.setItem('maison_deleted_products', safeJsonStringify(filteredDeleted));
    }
  } catch {}

  // 2. Optimistically update local cache & notify all open tabs/views in 0ms
  let list = [...currentProducts];
  const idx = list.findIndex((p) => p.id === sanitized.id);
  if (idx >= 0) {
    list[idx] = sanitized;
  } else {
    list = [sanitized, ...list];
  }
  const sortedList = sortProductsNewestFirst(list);

  try {
    localStorage.setItem('maison_products', safeJsonStringify(sortedList));
  } catch {}
  notifyStoreStateChanged('products', sortedList);

  // 3. Persist via POST /api/admin/db
  try {
    await adminDbRequest({
      op: 'set',
      collection: 'products',
      id: sanitized.id,
      data: payload,
      merge: true,
    });
  } catch (error) {
    console.error('Failed to save product in Firestore:', error);
    throw error;
  }

  return sortedList;
};

export const deleteProductAdmin = async (
  productId: string,
  currentProducts: Product[] = []
): Promise<Product[]> => {
  const cleanId = productId.trim();

  // 1. Update local deleted list & products cache immediately for instant UI response
  try {
    const deletedList: string[] = JSON.parse(localStorage.getItem('maison_deleted_products') || '[]');
    if (!deletedList.includes(cleanId)) {
      deletedList.push(cleanId);
      localStorage.setItem('maison_deleted_products', safeJsonStringify(deletedList));
    }
  } catch {}

  const list = currentProducts.length > 0
    ? currentProducts
    : (() => {
        try {
          const saved = localStorage.getItem('maison_products');
          return saved ? JSON.parse(saved) : [];
        } catch {
          return [];
        }
      })();

  const filtered = sortProductsNewestFirst(list.filter((p: Product) => p.id !== cleanId));
  try {
    localStorage.setItem('maison_products', safeJsonStringify(filtered));
  } catch {}
  notifyStoreStateChanged('products', filtered);

  // 2. Delete document via POST /api/admin/db
  try {
    await adminDbRequest({
      op: 'delete',
      collection: 'products',
      id: cleanId,
    });
  } catch (error) {
    console.error('Failed to delete product from Firestore:', error);
    throw error;
  }

  return filtered;
};

export const deleteMultipleProductsAdmin = async (
  productIds: string[],
  currentProducts: Product[] = []
): Promise<Product[]> => {
  const idsToDelete = new Set(productIds.map((id) => id.trim()));

  // 1. Update local deleted list & products cache immediately
  try {
    const deletedList: string[] = JSON.parse(localStorage.getItem('maison_deleted_products') || '[]');
    productIds.forEach((id) => {
      const cleanId = id.trim();
      if (!deletedList.includes(cleanId)) {
        deletedList.push(cleanId);
      }
    });
    localStorage.setItem('maison_deleted_products', safeJsonStringify(deletedList));
  } catch {}

  const list = currentProducts.length > 0
    ? currentProducts
    : (() => {
        try {
          const saved = localStorage.getItem('maison_products');
          return saved ? JSON.parse(saved) : [];
        } catch {
          return [];
        }
      })();

  const filtered = sortProductsNewestFirst(list.filter((p: Product) => !idsToDelete.has(p.id)));
  try {
    localStorage.setItem('maison_products', safeJsonStringify(filtered));
  } catch {}
  notifyStoreStateChanged('products', filtered);

  // 2. Delete documents via POST /api/admin/db in parallel
  await Promise.all(
    productIds.map((id) =>
      adminDbRequest({
        op: 'delete',
        collection: 'products',
        id: id.trim(),
      })
    )
  );

  return filtered;
};

export const resetDefaultProductsAdmin = async (): Promise<Product[]> => {
  try {
    try {
      localStorage.removeItem('maison_deleted_products');
    } catch {}

    // 1. Clear current products via POST /api/admin/db
    const listRes = await adminDbRequest<AdminDbListResponse<any>>({
      op: 'list',
      collection: 'products',
    });
    const deletePromises = (listRes.items || [])
      .filter((item) => item && item.id)
      .map((item) =>
        adminDbRequest({
          op: 'delete',
          collection: 'products',
          id: String(item.id),
        })
      );
    await Promise.all(deletePromises);

    // 2. Reseed default catalog
    const safeDefaults = PRODUCTS.filter((p) => !isBannedProductId(p.id));
    for (const prod of safeDefaults) {
      await adminDbRequest({
        op: 'set',
        collection: 'products',
        id: prod.id,
        data: sanitizeForFirestore(prod),
        merge: true,
      });
    }

    try {
      localStorage.setItem('maison_products', safeJsonStringify(safeDefaults));
    } catch {}

    notifyStoreStateChanged('products', safeDefaults);
    return safeDefaults;
  } catch (error) {
    console.error('Failed to reset default products:', error);
    const safeDefaults = PRODUCTS.filter((p) => !isBannedProductId(p.id));
    try {
      localStorage.setItem('maison_products', safeJsonStringify(safeDefaults));
    } catch {}
    return safeDefaults;
  }
};

// ==========================================
// STORE SETTINGS FIRESTORE PERSISTENCE
// ==========================================

function sanitizeSettings(settings: Partial<StoreSettings>, defaultSettings: StoreSettings): StoreSettings {
  if (!settings) return defaultSettings;
  let heroImageUrl = settings.heroImageUrl?.trim() || defaultSettings.heroImageUrl;
  if (
    typeof heroImageUrl === 'string' &&
    (heroImageUrl.includes('pb3glshlcqx6jhuapcpq') ||
      heroImageUrl.includes('vz8cdlvj2jqpd9ueb9uk'))
  ) {
    heroImageUrl = defaultSettings.heroImageUrl || 'https://res.cloudinary.com/s1vv6dqw/video/upload/ac_none,vc_h264,q_auto/v1788953187/touza_header_videos/qllptxwywqjkch6snkrm.mp4';
  }

  const philosophyImageUrl = settings.philosophyImageUrl
    ? ensureAutoOptimizedCloudinaryUrl(settings.philosophyImageUrl)
    : defaultSettings.philosophyImageUrl;

  const merged: StoreSettings = {
    ...defaultSettings,
    ...settings,
    heroImageUrl,
    philosophyImageUrl,
    // Ensure boolean and numeric shipping fields are preserved properly
    shippingFree: settings.shippingFree !== undefined ? settings.shippingFree : (defaultSettings.shippingFree ?? false),
    shippingFee: settings.shippingFee !== undefined ? Number(settings.shippingFee) : (defaultSettings.shippingFee ?? 100),
    shippingLabelAr: settings.shippingLabelAr || defaultSettings.shippingLabelAr || 'الشحن داخل مصر',
    shippingLabelEn: settings.shippingLabelEn || defaultSettings.shippingLabelEn || 'Express Delivery',
    shippingNoteAr: settings.shippingNoteAr || defaultSettings.shippingNoteAr || 'شامل جميع الرسوم والتوصيل للمحافظات.',
    shippingNoteEn: settings.shippingNoteEn || defaultSettings.shippingNoteEn || 'All duties & delivery across Egypt included.',
  };
  return merged;
}

const SETTINGS_STORAGE_KEY = 'maison_settings_v4';

export const getStoreSettingsAdmin = async (
  defaultSettings: StoreSettings
): Promise<StoreSettings> => {
  try {
    const settingsDocRef = doc(db, 'settings', 'store');
    const docSnap = await fetchWithTimeout(getDoc(settingsDocRef));
    
    if (!docSnap.exists()) {
      let settingsToSeed = defaultSettings;
      try {
        const saved = localStorage.getItem(SETTINGS_STORAGE_KEY) || localStorage.getItem('maison_settings');
        if (saved) {
          const parsed = JSON.parse(saved);
          if (parsed) {
            settingsToSeed = sanitizeSettings({ ...defaultSettings, ...parsed }, defaultSettings);
          }
        }
      } catch {}

      await setDoc(settingsDocRef, sanitizeForFirestore(settingsToSeed), { merge: true });
      localStorage.setItem(SETTINGS_STORAGE_KEY, safeJsonStringify(settingsToSeed));
      localStorage.setItem('maison_settings', safeJsonStringify(settingsToSeed));
      return settingsToSeed;
    }

    const remoteData = sanitizeSettings({ ...defaultSettings, ...(docSnap.data() as StoreSettings) }, defaultSettings);
    localStorage.setItem(SETTINGS_STORAGE_KEY, safeJsonStringify(remoteData));
    localStorage.setItem('maison_settings', safeJsonStringify(remoteData));
    return remoteData;
  } catch (error) {
    console.warn('Using offline fallback for store settings:', error);
    try {
      const saved = localStorage.getItem(SETTINGS_STORAGE_KEY) || localStorage.getItem('maison_settings');
      return saved ? sanitizeSettings({ ...defaultSettings, ...JSON.parse(saved) }, defaultSettings) : defaultSettings;
    } catch {
      return defaultSettings;
    }
  }
};

export interface InitialStoreDataCallbacks {
  onSettings?: (settings: StoreSettings) => void;
  onProducts?: (products: Product[]) => void;
  onCategories?: (categories: Category[]) => void;
  onPromoCodes?: (promoCodes: PromoCode[]) => void;
}

export const fetchInitialStoreData = async (
  defaultSettings: StoreSettings,
  callbacks?: InitialStoreDataCallbacks
): Promise<{
  settings: StoreSettings;
  products: Product[];
  categories: Category[];
  promoCodes: PromoCode[];
}> => {
  try {
    const FAST_TIMEOUT = 12000;

    const settingsPromise = fetchWithTimeout(
      getDocFromServer(doc(db, 'settings', 'store')).catch(() => getDoc(doc(db, 'settings', 'store'))),
      FAST_TIMEOUT
    )
      .then((docSnap) => {
        if (docSnap && docSnap.exists()) {
          const remote = sanitizeSettings({ ...defaultSettings, ...(docSnap.data() as StoreSettings) }, defaultSettings);
          try {
            localStorage.setItem(SETTINGS_STORAGE_KEY, safeJsonStringify(remote));
            localStorage.setItem('maison_settings', safeJsonStringify(remote));
          } catch {}
          if (callbacks?.onSettings) {
            try { callbacks.onSettings(remote); } catch {}
          }
          return remote;
        }
        return defaultSettings;
      })
      .catch(() => defaultSettings);

    const productsPromise = (async (): Promise<Product[]> => {
      try {
        // Fast-path: plain HTTPS REST query avoids WebChannel/IndexedDB delay
        const fastProducts = await fetchProductsFastFromServer(10000);
        if (fastProducts !== null) {
          if (callbacks?.onProducts) {
            try { callbacks.onProducts(fastProducts); } catch {}
          }
          return fastProducts;
        }

        const [snap, dSnap] = await Promise.all([
          fetchCollectionServerFirst(collection(db, 'products'), FAST_TIMEOUT),
          fetchCollectionServerFirst(collection(db, 'deleted_products'), 3500).catch(() => null),
        ]);

        const deletedSet = readLocalDeletedProductIds();
        if (dSnap) {
          dSnap.forEach((d) => deletedSet.add(d.id.trim()));
        }

        const list: Product[] = [];
        if (snap && !snap.empty) {
          snap.forEach((d) => {
            if (isBannedProductId(d.id)) {
              deleteDoc(doc(db, 'products', d.id)).catch(() => {});
              return;
            }
            if (!deletedSet.has(d.id.trim())) {
              list.push(sanitizeProduct({ id: d.id, ...d.data() } as Product));
            }
          });
        }

        const sorted = sortProductsNewestFirst(list);
        try {
          localStorage.setItem('maison_products', safeJsonStringify(sorted));
        } catch {}
        if (callbacks?.onProducts) {
          try { callbacks.onProducts(sorted); } catch {}
        }
        return sorted;
      } catch {
        try {
          const saved = localStorage.getItem('maison_products');
          if (saved !== null) {
            const parsed = JSON.parse(saved);
            if (Array.isArray(parsed)) {
              return sortProductsNewestFirst(parsed.filter((p: any) => p && !isBannedProductId(p.id)));
            }
          }
        } catch {}
        return [];
      }
    })();

    const categoriesPromise = (async (): Promise<Category[]> => {
      try {
        const fastCategories = await fetchCategoriesFastFromServer(10000);
        if (fastCategories && fastCategories.length > 0) {
          if (callbacks?.onCategories) {
            try { callbacks.onCategories(fastCategories); } catch {}
          }
          return fastCategories;
        }

        const snap = await fetchCollectionServerFirst(collection(db, 'categories'), FAST_TIMEOUT);
        if (snap && !snap.empty) {
          const list: Category[] = [];
          snap.forEach((d) => {
            const cData = d.data() as Category;
            list.push({
              id: d.id,
              ...cData,
              imageUrl: ensureAutoOptimizedCloudinaryUrl(cData.imageUrl),
            } as Category);
          });
          if (list.length > 0) {
            try {
              localStorage.setItem('maison_categories', safeJsonStringify(list));
            } catch {}
            if (callbacks?.onCategories) {
              try { callbacks.onCategories(list); } catch {}
            }
            return list;
          }
        }
        const defaultCats = DEFAULT_CATEGORIES.map((c) => ({
          ...c,
          imageUrl: ensureAutoOptimizedCloudinaryUrl(c.imageUrl),
        }));
        if (callbacks?.onCategories) {
          try { callbacks.onCategories(defaultCats); } catch {}
        }
        return defaultCats;
      } catch {
        return DEFAULT_CATEGORIES;
      }
    })();

    const promoCodesPromise = fetchWithTimeout(getDocs(collection(db, 'promoCodes')), FAST_TIMEOUT)
      .then((snap) => {
        if (snap && !snap.empty) {
          const list: PromoCode[] = [];
          snap.forEach((d) => {
            list.push({ id: d.id, ...d.data() } as PromoCode);
          });
          if (list.length > 0) {
            try {
              localStorage.setItem('maison_promos', safeJsonStringify(list));
            } catch {}
            if (callbacks?.onPromoCodes) {
              try { callbacks.onPromoCodes(list); } catch {}
            }
            return list;
          }
        }
        return [];
      })
      .catch(() => []);

    const [settings, products, categories, promoCodes] = await Promise.all([
      settingsPromise,
      productsPromise,
      categoriesPromise,
      promoCodesPromise,
    ]);

    return { settings, products, categories, promoCodes };
  } catch (e) {
    console.warn('fetchInitialStoreData fallback:', e);
    return {
      settings: defaultSettings,
      products: [],
      categories: [],
      promoCodes: [],
    };
  }
};

export const subscribeToStoreSettings = (
  defaultSettings: StoreSettings,
  callback: (settings: StoreSettings) => void
): (() => void) => {
  try {
    const settingsDocRef = doc(db, 'settings', 'store');
    const unsubscribe = onSnapshot(
      settingsDocRef,
      (docSnap) => {
        if (docSnap.exists()) {
          const remoteData = sanitizeSettings({ ...defaultSettings, ...(docSnap.data() as StoreSettings) }, defaultSettings);
          localStorage.setItem(SETTINGS_STORAGE_KEY, safeJsonStringify(remoteData));
          localStorage.setItem('maison_settings', safeJsonStringify(remoteData));
          callback(remoteData);
        }
      },
      (err) => {
        console.warn('Realtime settings listener notice:', err);
      }
    );
    return unsubscribe;
  } catch (error) {
    console.warn('Could not initialize realtime settings listener:', error);
    return () => {};
  }
};

export const saveStoreSettingsAdmin = async (
  newSettings: StoreSettings
): Promise<StoreSettings> => {
  // 1. Immediately cache locally so UI updates synchronously
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, safeJsonStringify(newSettings));
    localStorage.setItem('maison_settings', safeJsonStringify(newSettings));
    window.dispatchEvent(new CustomEvent('touza_settings_updated', { detail: newSettings }));
  } catch {}

  notifyStoreStateChanged('settings', newSettings);

  // 2. Persist via POST /api/admin/db
  try {
    await adminDbRequest({
      op: 'set',
      collection: 'settings',
      id: 'store',
      data: sanitizeForFirestore(newSettings),
      merge: true,
    });
    return newSettings;
  } catch (error) {
    console.error('Failed to save store settings via admin API:', error);
    throw error;
  }
};

// ==========================================
// PROMO CODES FIRESTORE PERSISTENCE
// ==========================================

export const getAllPromoCodesAdmin = async (
  defaultPromos: PromoCode[]
): Promise<PromoCode[]> => {
  const deletedPromosLocal: string[] = JSON.parse(
    localStorage.getItem('maison_deleted_promos') || '[]'
  );
  const deletedSet = new Set(deletedPromosLocal.map((id) => id.trim()));

  try {
    const deletedSnap = await fetchWithTimeout(getDocs(collection(db, 'deleted_promos')));
    deletedSnap.forEach((d) => {
      deletedSet.add(d.id.trim());
    });
  } catch {}

  try {
    const promosRef = collection(db, 'promoCodes');
    const snapshot = await fetchWithTimeout(getDocs(promosRef));

    const firestorePromos: PromoCode[] = [];
    snapshot.forEach((docSnap) => {
      if (!deletedSet.has(docSnap.id.trim())) {
        firestorePromos.push({ id: docSnap.id, ...docSnap.data() } as PromoCode);
      }
    });

    if (firestorePromos.length > 0) {
      localStorage.setItem('maison_promos', safeJsonStringify(firestorePromos));
      return firestorePromos;
    }

    const filteredDefaults = defaultPromos.filter((p) => !deletedSet.has(p.id));
    return filteredDefaults;
  } catch (error) {
    console.warn('Using offline fallback for promo codes:', error);
    try {
      const saved = localStorage.getItem('maison_promos');
      if (saved) {
        const parsed: PromoCode[] = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed.filter((p) => !deletedSet.has(p.id));
      }
    } catch {}
    return defaultPromos.filter((p) => !deletedSet.has(p.id));
  }
};

/**
 * Real-time Promo Codes Listener
 */
export const subscribeToPromoCodes = (
  defaultPromos: PromoCode[],
  callback: (promos: PromoCode[]) => void
): (() => void) => {
  const deletedPromosLocal: string[] = JSON.parse(
    localStorage.getItem('maison_deleted_promos') || '[]'
  );
  const deletedSet = new Set(deletedPromosLocal.map((id) => id.trim()));

  try {
    const promosRef = collection(db, 'promoCodes');
    const unsubscribe = onSnapshot(
      promosRef,
      (snapshot) => {
        const firestorePromos: PromoCode[] = [];
        snapshot.forEach((docSnap) => {
          if (!deletedSet.has(docSnap.id.trim())) {
            firestorePromos.push({ id: docSnap.id, ...docSnap.data() } as PromoCode);
          }
        });
        if (firestorePromos.length > 0) {
          localStorage.setItem('maison_promos', safeJsonStringify(firestorePromos));
          callback(firestorePromos);
        }
      },
      (err) => {
        console.warn('Realtime promo codes listener error:', err);
      }
    );
    return unsubscribe;
  } catch (error) {
    console.warn('Could not initialize realtime promo codes listener:', error);
    return () => {};
  }
};

export const savePromoCodeAdmin = async (
  promoData: PromoCode
): Promise<boolean> => {
  try {
    // Remove from local deleted tracking if re-added
    try {
      const deletedPromos: string[] = JSON.parse(localStorage.getItem('maison_deleted_promos') || '[]');
      const filtered = deletedPromos.filter((id) => id !== promoData.id);
      localStorage.setItem('maison_deleted_promos', safeJsonStringify(filtered));
    } catch {}

    await adminDbRequest({
      op: 'set',
      collection: 'promoCodes',
      id: promoData.id,
      data: sanitizeForFirestore(promoData),
      merge: true,
    });
    
    try {
      const existing: PromoCode[] = JSON.parse(localStorage.getItem('maison_promos') || '[]');
      const updated = [promoData, ...existing.filter((p) => p.id !== promoData.id)];
      localStorage.setItem('maison_promos', safeJsonStringify(updated));
      notifyStoreStateChanged('promos', updated);
    } catch {}

    return true;
  } catch (error) {
    console.error('Failed to save promo code via admin API:', error);
    throw error;
  }
};

export const deletePromoCodeAdmin = async (
  promoId: string
): Promise<boolean> => {
  try {
    await adminDbRequest({
      op: 'delete',
      collection: 'promoCodes',
      id: promoId,
    });

    try {
      const existing: PromoCode[] = JSON.parse(localStorage.getItem('maison_promos') || '[]');
      const filtered = existing.filter((p) => p.id !== promoId);
      localStorage.setItem('maison_promos', safeJsonStringify(filtered));
      notifyStoreStateChanged('promos', filtered);

      const deletedPromos: string[] = JSON.parse(localStorage.getItem('maison_deleted_promos') || '[]');
      if (!deletedPromos.includes(promoId)) {
        deletedPromos.push(promoId);
        localStorage.setItem('maison_deleted_promos', safeJsonStringify(deletedPromos));
      }
    } catch {}

    return true;
  } catch (error) {
    console.error('Failed to delete promo code via admin API:', error);
    throw error;
  }
};

export const deleteNewsletterCampaignAdmin = async (
  campaignId: string
): Promise<boolean> => {
  try {
    await adminDbRequest({
      op: 'delete',
      collection: 'newsletterCampaigns',
      id: campaignId,
    });
    try {
      const existing: NewsletterCampaign[] = JSON.parse(localStorage.getItem('maison_campaigns') || '[]');
      const filtered = existing.filter((c) => c.id !== campaignId);
      localStorage.setItem('maison_campaigns', safeJsonStringify(filtered));
    } catch {}
    return true;
  } catch (error) {
    console.error('Failed to delete campaign:', error);
    throw error;
  }
};

export const incrementPromoCodeUsageAdmin = async (
  promoId: string
): Promise<number> => {
  try {
    const promoDocRef = doc(db, 'promoCodes', promoId);
    const snap = await fetchWithTimeout(getDoc(promoDocRef));
    let newCount = 1;
    if (snap.exists()) {
      const data = snap.data();
      newCount = (data.usedCount || 0) + 1;
      await setDoc(promoDocRef, { usedCount: newCount }, { merge: true });
    } else {
      await setDoc(promoDocRef, { usedCount: 1 }, { merge: true });
    }
    return newCount;
  } catch (error) {
    console.error('Failed to increment promo code usage in Firestore:', error);
    return 1;
  }
};

/**
 * Migrates all existing stored image URLs in Firestore (products, categories, settings, reviews)
 * to ensure any Cloudinary image URLs include 'f_auto,q_auto/'.
 */
export const migrateFirestoreCloudinaryUrls = async (): Promise<{
  migratedProducts: number;
  migratedCategories: number;
  migratedSettings: boolean;
  migratedReviews: number;
}> => {
  let migratedProducts = 0;
  let migratedCategories = 0;
  let migratedSettings = false;
  let migratedReviews = 0;

  try {
    // 1. Products Migration
    const prodListRes = await adminDbRequest<AdminDbListResponse<any>>({
      op: 'list',
      collection: 'products',
    });
    const prodUpdates: Promise<unknown>[] = [];

    for (const item of prodListRes.items || []) {
      const docId = String(item?.id || '');
      if (!docId || isBannedProductId(docId)) continue;
      const data = item as Product;
      const originalImages = Array.isArray(data.images) ? data.images : ((data as any).imageUrl ? [(data as any).imageUrl] : []);
      const originalColors = Array.isArray(data.colors) ? data.colors : [];

      let needsUpdate = false;
      const updatedImages = originalImages.map((img) => {
        const optimized = ensureAutoOptimizedCloudinaryUrl(img);
        if (optimized !== img) needsUpdate = true;
        return optimized;
      });

      const updatedColors = originalColors.map((col) => {
        const optimized = ensureAutoOptimizedCloudinaryUrl(col.imageUrl);
        if (optimized !== col.imageUrl) needsUpdate = true;
        return { ...col, imageUrl: optimized };
      });

      if (needsUpdate) {
        migratedProducts++;
        const sanitized = sanitizeProduct({
          ...data,
          id: docId,
          images: updatedImages,
          colors: updatedColors,
        });
        prodUpdates.push(
          adminDbRequest({
            op: 'set',
            collection: 'products',
            id: docId,
            data: sanitizeForFirestore(sanitized),
            merge: true,
          })
        );
      }
    }
    await Promise.all(prodUpdates);

    // 2. Categories Migration
    const catListRes = await adminDbRequest<AdminDbListResponse<any>>({
      op: 'list',
      collection: 'categories',
    });
    const catUpdates: Promise<unknown>[] = [];

    for (const item of catListRes.items || []) {
      const docId = String(item?.id || '');
      const data = item as Category;
      if (docId && data.imageUrl) {
        const optimized = ensureAutoOptimizedCloudinaryUrl(data.imageUrl);
        if (optimized !== data.imageUrl) {
          migratedCategories++;
          catUpdates.push(
            adminDbRequest({
              op: 'set',
              collection: 'categories',
              id: docId,
              data: { imageUrl: optimized },
              merge: true,
            })
          );
        }
      }
    }
    await Promise.all(catUpdates);

    // 3. Settings Migration
    const settingsRes = await adminDbRequest<AdminDbGetResponse<StoreSettings>>({
      op: 'get',
      collection: 'settings',
      id: 'store',
    });
    if (settingsRes.exists && settingsRes.item) {
      const sData = settingsRes.item;
      let sUpdateNeeded = false;
      const updatedS: any = {};

      if (sData.philosophyImageUrl) {
        const opt = ensureAutoOptimizedCloudinaryUrl(sData.philosophyImageUrl);
        if (opt !== sData.philosophyImageUrl) {
          updatedS.philosophyImageUrl = opt;
          sUpdateNeeded = true;
        }
      }
      if ((sData as any).logoUrl) {
        const opt = ensureAutoOptimizedCloudinaryUrl((sData as any).logoUrl);
        if (opt !== (sData as any).logoUrl) {
          updatedS.logoUrl = opt;
          sUpdateNeeded = true;
        }
      }
      if ((sData as any).bannerImageUrl) {
        const opt = ensureAutoOptimizedCloudinaryUrl((sData as any).bannerImageUrl);
        if (opt !== (sData as any).bannerImageUrl) {
          updatedS.bannerImageUrl = opt;
          sUpdateNeeded = true;
        }
      }

      if (sUpdateNeeded) {
        migratedSettings = true;
        await adminDbRequest({
          op: 'set',
          collection: 'settings',
          id: 'store',
          data: sanitizeForFirestore(updatedS),
          merge: true,
        });
      }
    }

    // 4. Reviews Migration
    const revsListRes = await adminDbRequest<AdminDbListResponse<any>>({
      op: 'list',
      collection: 'reviews',
    });
    const revUpdates: Promise<unknown>[] = [];

    for (const item of revsListRes.items || []) {
      const docId = String(item?.id || '');
      if (!docId) continue;
      const rData = item as SavedReview;
      let rNeedsUpdate = false;
      let userPhoto = rData.userPhoto;
      if (userPhoto) {
        const opt = ensureAutoOptimizedCloudinaryUrl(userPhoto);
        if (opt !== userPhoto) {
          userPhoto = opt;
          rNeedsUpdate = true;
        }
      }

      let images = (rData as any).images;
      if (Array.isArray(images)) {
        images = images.map((img: string) => {
          const opt = ensureAutoOptimizedCloudinaryUrl(img);
          if (opt !== img) rNeedsUpdate = true;
          return opt;
        });
      }

      if (rNeedsUpdate) {
        migratedReviews++;
        revUpdates.push(
          adminDbRequest({
            op: 'set',
            collection: 'reviews',
            id: docId,
            data: {
              ...(userPhoto ? { userPhoto } : {}),
              ...(images ? { images } : {}),
            },
            merge: true,
          })
        );
      }
    }
    await Promise.all(revUpdates);

    console.log(
      `Cloudinary URL Migration completed: ${migratedProducts} products, ${migratedCategories} categories, ${migratedReviews} reviews updated.`
    );
  } catch (err) {
    console.warn('Cloudinary URL migration notice:', err);
  }

  return {
    migratedProducts,
    migratedCategories,
    migratedSettings,
    migratedReviews,
  };
};



