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
  "/sales-reps-old": ["admin", "super_admin"],
  "/corporate-customers": ["admin", "super_admin"],
  "/purchase-orders": ["admin", "super_admin"],
  "/purchase-order/:id": ["admin", "super_admin"],
  "/packing-list/:id": ["admin", "super_admin"],
  "/customer-balances-old": ["admin", "super_admin"],
  "/follow-up-actions": ["sales_rep", "sales_manager", "admin", "super_admin"],
  "/system-logs": ["super_admin"],
};

/** Resolve the six-tier role for the current user */
export function useRole() {
  const { user } = useAuth();
  const role: UserRole = (user?.role as UserRole) || "sales_rep";

  const isSalesRep = role === "sales_rep";
  const isSalesManager = role === "sales_manager";
  const isPicker = role === "picker";
  const isDriver = role === "driver";
  const isAdmin = role === "admin";
  const isSuperAdmin = role === "super_admin";

  /** Check if current role can access a given route path */
  const canAccess = (path: string): boolean => {
    if (isSuperAdmin) return true;
    // Match exact or pattern routes (e.g. "/customer/:id" or "/statement/:customerId")
    for (const [route, roles] of Object.entries(ROUTE_PERMISSIONS)) {
      const routeRegex = new RegExp("^" + route.replace(/:[^/]+/g, "[^/]+") + "$");
      if (routeRegex.test(path)) {
        return roles.includes(role);
      }
    }
    // Default: allow if not restricted
    return true;
  };

  return {
    role,
    isSalesRep,
    isSalesManager,
    isPicker,
    isDriver,
    isAdmin,
    isSuperAdmin,
    canAccess,
  };
}
