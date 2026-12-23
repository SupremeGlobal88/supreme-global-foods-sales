import { useState } from "react";
import { useRole } from "@/hooks/useRole";
import { useAuth } from "@/hooks/useAuth";
import OrdersPage from "./OrdersPage";
import PickingView from "./PickingView";
import DeliveryView from "./DeliveryView";
import ReadyDispatchPanel from "./ReadyDispatchPanel";
import SampleTrackingView from "./SampleTrackingView";
import { Building2, Factory, FileText, Truck, FlaskConical } from "lucide-react";

/**
 * CLUSTER SPINE (script) — the Order page IS the workflow hub:
 *   TAB1 The Office   — incoming order queue (the existing orders page, unchanged)
 *   TAB2 The Factory  — electronic picking
 *   TAB3 Ready for Delivery — order photos linked to invoices, SGF/RC generation, on-route notify
 *   TAB4 Trip Sheet   — the driver's paperless run
 * Picker/driver logins keep their dedicated full-screen views (same as before).
 */
export default function OrdersHub() {
  const { user } = useAuth();
  const { isAdmin } = useRole();
  const [tab, setTab] = useState<"office" | "factory" | "dispatch" | "trip" | "samples">("office");

  // Role guards — identical behaviour to the dedicated logins before the hub.
  if (user?.role === "picker") return <PickingView />;
  if (user?.role === "driver") return <DeliveryView />;

  const tabs = [
    { key: "office" as const, label: "1 · The Office", sub: "Order queue", icon: Building2 },
    { key: "samples" as const, label: "5 · Samples", sub: "Rep collection", icon: FlaskConical },
    ...(isAdmin
      ? [
          { key: "factory" as const, label: "2 · The Factory", sub: "Picking", icon: Factory },
          { key: "dispatch" as const, label: "3 · Ready for Delivery", sub: "Invoices + dispatch", icon: FileText },
          { key: "trip" as const, label: "4 · Trip Sheet", sub: "Driver run", icon: Truck },
        ]
      : []),
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap gap-2">
        {tabs.map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={() => setTab(t.key)}
            className="flex items-center gap-2 px-4 py-2.5 rounded-lg text-xs font-body font-semibold transition-all cursor-pointer"
            style={{
              backgroundColor: tab === t.key ? "#D4A843" : "#18191A",
              color: tab === t.key ? "#0A0A0B" : "#8A8B8C",
              border: tab === t.key ? "none" : "1px solid #2A2B2C",
            }}
          >
            <t.icon className="w-4 h-4" />
            <span>{t.label}</span>
            <span className="hidden md:inline font-normal" style={{ color: tab === t.key ? "#0A0A0B" : "#5A5B5C" }}>
              — {t.sub}
            </span>
          </button>
        ))}
      </div>

      {tab === "samples" ? (
        <SampleTrackingView />
      ) : tab === "factory" ? (
        <PickingView />
      ) : tab === "dispatch" ? (
        <ReadyDispatchPanel />
      ) : tab === "trip" ? (
        <DeliveryView />
      ) : (
        <OrdersPage />
      )}
    </div>
  );
}
