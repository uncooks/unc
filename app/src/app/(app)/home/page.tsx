import { Suspense } from "react";
import { HomeDashboard } from "@/components/home-dashboard";
import { SettingsBootParam } from "@/components/settings/settings-boot-param";

export default function AppHomePage() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* useSearchParams needs a Suspense boundary. */}
      <Suspense fallback={null}>
        <SettingsBootParam />
      </Suspense>
      <HomeDashboard />
    </div>
  );
}
