import { useAuth } from "./useAuth";

/** Six-tier role system:
 *  sales_rep     → own customers, place orders, view stock, appointments, follow-ups
 *  sales_manager → sales rep powers + VIEW-ONLY team data (dashboard, appointments,
 *                  follow-ups, rep reports, invoices, sales reps list)
 *  picker        → factory picking staff. NO pricing anywhere. Picks orders
 *                  pending → ready (digital picking view, Phase 2).
 *  driver        → delivers orders, captures signature/photo at the door.
 *                  Sees customer, items and cash-collection flag (Phase 2 delivery view).
 *  admin         → all data, invoices, collections, payments, settings
 *  super_admin   → everything + user management
 */

export type UserRole = "sales_rep" | "sales_manager" | "picker" | "driver" | "admin" | "super_admin";

/** Route permission map: which roles can access each route */
const ROUTE_PERMISSIONS: Record<string, UserRole[]> = {
  "/dashboard":     ["sales_rep", "sales_manager", "admin", "super_admin"],
  "/stock":         ["sales_rep", "sales_manager", "admin", "super_admin"],
  "/customers":     ["sales_rep", "sales_manager", "admin", "super_admin"],
  "/orders":        ["sales_rep", "sales_manager", "picker", "driver", "admin", "super_admin"],
  "/invoices":      ["sales_manager", "admin", "super_admin"],
  "/statement/:customerId": ["admin", "super_admin"],
  "/appointments":  ["sales_rep", "sales_manager", "admin", "super_admin"],
  "/sales-reps":    ["sales_manager", "admin", "super_admin"],
  "/collections":   ["admin", "super_admin"],
  "/cashup":        ["admin", "super_admin"],
  "/follow-ups":    ["sales_rep", "sales_manager", "admin", "super_admin"],
  "/sample-reports":["sales_rep", "sales_manager", "admin", "super_admin"],
  "/settings":      ["admin", "super_admin"],
  "/users":         ["super_admin"],
  "/audit":         ["admin", "super_admin"],
  "/historical-import": ["admin", "super_admin"],
  "/bank-import": ["admin", "super_admin"],
  "/my-invoices": ["sales_rep", "sales_manager", "admin", "super_admin"],
  "/customer-statement": ["admin", "super_admin"],
  "/sales-rep-reports": ["sales_rep", "sales_manager", "admin", "super_admin"],
  "/sales-report": ["sales_rep", "sales_manager", "admin", "super_admin"],
  "/customer-balances": ["admin", "super_admin"],
  "/corporate-customers": ["admin", "super_admin"],
  "/purchase-orders": ["admin", "super_admin"],
  "/purchase-order/:id": ["admin", "super_admin"],
  "/packing-list/:id": ["admin", "super_admin"],
};

/** Page-level action permissions */
const ACTION_PERMISSIONS = {
  // Stock
  stockView:     ["sales_rep", "sales_manager", "admin", "super_admin"],
  stockEdit:     ["admin", "super_admin"],
  stockUpload:   ["admin", "super_admin"],

  // Customers
  customerViewOwn: ["sales_rep", "sales_manager", "admin", "super_admin"],
  customerViewAll: ["sales_manager", "admin", "super_admin"],
  customerEdit:    ["admin", "super_admin"],
  customerDelete:  ["admin", "super_admin"],
  customerImport:  ["admin", "super_admin"],

  // Orders
  orderPlace:     ["sales_rep", "sales_manager", "admin", "super_admin"],
  orderEditOwn:   ["sales_rep", "sales_manager", "admin", "super_admin"],
  orderEditAll:   ["admin", "super_admin"],
  orderStatusFlow:["admin", "super_admin"], // Mark Picking/Ready/Delivered
  orderCancel:    ["admin", "super_admin"],

  // Invoices
  invoiceView:    ["sales_manager", "admin", "super_admin"],
  invoicePrint:   ["sales_manager", "admin", "super_admin"],
  invoiceEmail:   ["sales_manager", "admin", "super_admin"],
  invoicePayment: ["admin", "super_admin"],
  invoiceEditPay: ["admin", "super_admin"],

  // Collections
  collectionsView:   ["admin", "super_admin"],
  collectionsAction: ["admin", "super_admin"],

  // Settings
  settingsView:      ["admin", "super_admin"],
  settingsCloudSync: ["super_admin"],

  // Users
  userManage:        ["super_admin"],
} as const;

export function useRole() {
  const { user } = useAuth();
  const role = (user?.role as UserRole) || "sales_rep";

  /** Check if current user has a specific role or higher */
  const isRole = (r: UserRole) => {
    if (role === "super_admin") return true; // super_admin can do everything
    if (role === "admin") return r !== "super_admin"; // admin covers sales_manager + sales_rep
    if (role === "sales_manager") return r === "sales_manager" || r === "sales_rep";
    return r === "sales_rep";
  };

  const isSalesRep = role === "sales_rep";
  const isSalesManager = role === "sales_manager";
  const isAdmin = role === "admin" || role === "super_admin";
  const isSuperAdmin = role === "super_admin";
  /** View-only access to ALL team data (not edit rights) — admin or sales manager */
  const canViewAll = isAdmin || isSalesManager;

  /** Check if current user can access a route */
  const canAccess = (path: string) => {
    // Exact match first
    const allowed = ROUTE_PERMISSIONS[path];
    if (allowed) return allowed.includes(role);
    // Handle dynamic routes like /statement/:customerId
    for (const route of Object.keys(ROUTE_PERMISSIONS)) {
      if (route.includes(":")) {
        const regex = new RegExp("^" + route.replace(/:[^/]+/g, "[^/]+") + "$");
        if (regex.test(path)) {
          return ROUTE_PERMISSIONS[route].includes(role);
        }
      }
    }
    return false;
  };

  /** Check if current user has a specific action permission */
  const can = (action: keyof typeof ACTION_PERMISSIONS) => {
    const allowed = ACTION_PERMISSIONS[action];
    if (!allowed) return false;
    return allowed.includes(role);
  };

  /** Filter navigation items by role */
  const filterNav = (items: Array<{ path: string; label: string; icon: any }>) => {
    return items.filter((item) => canAccess(item.path));
  };

  return {
    role,
    isSalesRep,
    isSalesManager,
    isAdmin,
    isSuperAdmin,
    canViewAll,
    isRole,
    canAccess,
    can,
    filterNav,
  };
}
