export const sidebarPreference = "adt-sidebar";

export const applicationIdentity = {
  name: "Artifact Toolkit",
  purpose: "Manage reusable work assets",
} as const;

export const primaryNavigation = [
  { label: "Conversations", href: "/conversations", match: ["/conversations"] },
  { label: "Advisor", href: "/advisor", match: ["/advisor"] },
  { label: "Workflows", href: "/workflows", match: ["/workflows", "/tools", "/security"] },
  { label: "Files", href: "/files", match: ["/files"] },
  { label: "Artifacts", href: "/", match: ["/", "/artifacts"] },
  { label: "Diagnostics", href: "/diagnostics", match: ["/diagnostics"] },
  { label: "Settings", href: "/settings", match: ["/settings"] },
] as const;

export type PrimaryNavigationItem = (typeof primaryNavigation)[number];

export function isPrimaryNavigationActive(item: PrimaryNavigationItem, pathname: string) {
  const normalized = pathname === "" ? "/" : pathname;
  return item.match.some((prefix) => normalized === prefix || (prefix !== "/" && normalized.startsWith(`${prefix}/`)));
}

export function primaryNavigationState(pathname: string) {
  return primaryNavigation.map((item) => ({ ...item, active: isPrimaryNavigationActive(item, pathname) }));
}
