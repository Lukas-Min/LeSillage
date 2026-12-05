"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { SignOutButton } from "@/components/store/sign-out-overlay";
import { Breadcrumbs, type BreadcrumbItem } from "@/components/ui/breadcrumbs";
import { Button } from "@/components/ui/button";
import { Sheet, SheetClose, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import {
  User,
  ShoppingBag,
  Heart,
  MapPin,
  Bell,
  Archive,
  Trash2,
  LayoutDashboard,
  Package,
  Users,
  ScrollText,
  Tag,
  QrCode,
  Settings,
  MoreHorizontal,
} from "lucide-react";
import { cn } from "@/lib/utils";

export type AccountNavItem = {
  href: string;
  label: string;
  description?: string;
  icon: React.ComponentType<{ className?: string }>;
  exact?: boolean;
  destructive?: boolean;
};

export const accountNavItems: AccountNavItem[] = [
  { href: "/account", label: "Home", icon: LayoutDashboard, exact: true },
  { href: "/account/profile", label: "Profile", icon: User },
  { href: "/account/orders", label: "Orders", icon: ShoppingBag },
  { href: "/account/promo-codes", label: "Promo codes", icon: Tag },
  { href: "/account/addresses", label: "Addresses", icon: MapPin },
  { href: "/account/wishlist", label: "Wishlist", icon: Heart },
  { href: "/account/notifications", label: "Notifications", icon: Bell },
  { href: "/account/delete", label: "Delete account", icon: Trash2, destructive: true },
  // Kept for the archive page's breadcrumb. The link itself lives on the
  // profile, not in this sidebar. customerPrimaryItems indexes this array
  // (0, 2, 5), so do not insert anything before Wishlist.
  { href: "/account/archive", label: "Archive account", icon: Archive, destructive: true },
];

export const adminNavItems: AccountNavItem[] = [
  { href: "/admin/orders", label: "Orders", icon: ShoppingBag },
  { href: "/admin/products", label: "Products", icon: Package },
  { href: "/admin/customers", label: "Customers", icon: Users },
  { href: "/admin/audit", label: "Audit log", icon: ScrollText },
  { href: "/admin/promo", label: "Promo & delivery", icon: Tag },
  { href: "/admin/qr", label: "QR codes", icon: QrCode },
  { href: "/admin/settings", label: "Admin settings", icon: Settings },
];

function isActive(pathname: string, item: AccountNavItem) {
  if (item.exact) return pathname === item.href;
  return pathname === item.href || pathname.startsWith(item.href + "/");
}

const adminHomeItem: AccountNavItem = { href: "/admin", label: "Dashboard", icon: LayoutDashboard, exact: true };

/** Wraps a nav link in SheetClose when rendered inside a Sheet (the mobile
 *  "More" menu and the header's account-preview panel) so tapping it both
 *  navigates and closes the sheet — outside a Sheet (the static desktop
 *  sidebar) it renders the plain Link untouched. */
function NavLinkItem({ href, children, className }: { href: string; children: React.ReactNode; className?: string }) {
  const link = (
    <Link href={href} className={className}>
      {children}
    </Link>
  );
  return <SheetClose asChild>{link}</SheetClose>;
}

function NavList({
  items,
  pathname,
  closeOnNavigate,
}: {
  items: AccountNavItem[];
  pathname: string;
  closeOnNavigate: boolean;
}) {
  return (
    <ul className="space-y-1">
      {items.map((item) => {
        const Icon = item.icon;
        const active = isActive(pathname, item);
        const linkClassName = cn(
          "flex min-h-11 items-center gap-3 rounded-md px-3 text-sm transition-colors",
          active
            ? "bg-gold/15 font-medium text-foreground"
            : "text-muted-foreground hover:bg-muted hover:text-foreground",
          item.destructive && !active ? "text-destructive/80 hover:bg-destructive/5" : "",
        );
        return (
          <li key={item.href}>
            {closeOnNavigate ? (
              <NavLinkItem href={item.href} className={linkClassName}>
                <Icon className="h-4 w-4" />
                <span>{item.label}</span>
              </NavLinkItem>
            ) : (
              <Link href={item.href} className={linkClassName}>
                <Icon className="h-4 w-4" />
                <span>{item.label}</span>
              </Link>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** The full nav — every item plus sign out (and, for admin, a link back to
 *  the customer account). Shared by the desktop sidebar, the mobile "More"
 *  sheet below, and the header's account-preview sheet, so none of them
 *  drift out of sync with each other. `closeOnNavigate` should be true
 *  whenever this renders inside a Sheet (both mobile usages) and false for
 *  the static desktop sidebar, which isn't inside one. */
export function SidebarContent({ isAdmin, closeOnNavigate = false }: { isAdmin: boolean; closeOnNavigate?: boolean }) {
  const pathname = usePathname() ?? "";
  // An admin gets the admin menu everywhere except their own /account pages,
  // which need the account menu (and a way back to the admin).
  const showAdmin = isAdmin && !pathname.startsWith("/account");
  const items = showAdmin
    ? [adminHomeItem, ...adminNavItems]
    : accountNavItems.filter((item) => item.href !== "/account/archive");
  const accountLinkClassName = "h-11 w-full justify-center gap-3 rounded-md px-3";
  const switchLink = showAdmin
    ? { href: "/account", label: "My account", Icon: User }
    : { href: "/admin", label: "Admin dashboard", Icon: LayoutDashboard };
  const switchButton = (
    <Button asChild variant="outline" className={accountLinkClassName}>
      <Link href={switchLink.href}>
        <switchLink.Icon className="h-4 w-4" />
        {switchLink.label}
      </Link>
    </Button>
  );
  return (
    <>
      <NavList items={items} pathname={pathname} closeOnNavigate={closeOnNavigate} />
      <div className="mt-4 space-y-1.5 border-t border-border/60 pt-4">
        {isAdmin ? (closeOnNavigate ? <SheetClose asChild>{switchButton}</SheetClose> : switchButton) : null}
        <SignOutButton variant="outline" className={accountLinkClassName} />
      </div>
    </>
  );
}

export function AccountSidebar({ isAdmin = false }: { isAdmin?: boolean }) {
  return (
    <nav className="hidden w-56 shrink-0 md:block">
      <SidebarContent isAdmin={isAdmin} />
    </nav>
  );
}

/** Mobile-only: the bottom tab bar only has room for a few items, so
 *  everything else desktop's sidebar shows (remaining nav items, sign out,
 *  and for admin the "My account" link) lives behind this "More" sheet —
 *  same content as the desktop sidebar, just reachable a different way. */
function AccountMoreMenu({ isAdmin, inAdmin }: { isAdmin: boolean; inAdmin: boolean }) {
  return (
    <Sheet>
      <SheetTrigger asChild>
        <button
          type="button"
          className="flex min-h-11 w-full min-w-11 flex-col items-center justify-center gap-0.5 rounded-md px-3 text-[11px] font-medium whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground"
        >
          <MoreHorizontal className="h-4 w-4" />
          <span>More</span>
        </button>
      </SheetTrigger>
      <SheetContent side="bottom" className="max-h-[80vh] overflow-y-auto pb-6">
        <SheetHeader>
          <SheetTitle className="font-serif-display text-xl">{inAdmin ? "Admin menu" : "Your account"}</SheetTitle>
        </SheetHeader>
        <div className="px-4">
          <SidebarContent isAdmin={isAdmin} closeOnNavigate />
        </div>
      </SheetContent>
    </Sheet>
  );
}

const ID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** "7f0c…-…/skus/new" → "Details · Skus · New": a raw ID means nothing in a
 *  breadcrumb (the page's own heading names the record), so it reads as
 *  "Details". */
function trailingCrumbLabel(trailing: string): string {
  return trailing
    .split("/")
    .map((segment) => decodeURIComponent(segment))
    .map((segment) =>
      ID_SEGMENT.test(segment) ? "Details" : segment.charAt(0).toUpperCase() + segment.slice(1).replace(/-/g, " "),
    )
    .join(" · ");
}

export function SectionBreadcrumbs({ isAdmin = false }: { isAdmin?: boolean }) {
  const pathname = usePathname() ?? "";
  const rootHref = isAdmin ? "/admin" : "/account";
  const rootLabel = isAdmin ? "Admin" : "Account";
  const items: BreadcrumbItem[] = [{ label: rootLabel, href: rootHref }];

  if (pathname === rootHref) {
    return <Breadcrumbs items={items} className="2xl:mx-0 2xl:max-w-none" />;
  }

  const candidates = isAdmin ? [adminHomeItem, ...adminNavItems] : accountNavItems;
  const match = candidates
    .filter((item) => item.href !== rootHref && (pathname === item.href || pathname.startsWith(item.href + "/")))
    .sort((a, b) => b.href.length - a.href.length)[0];

  if (match) {
    const trailing = pathname.slice(match.href.length).replace(/^\//, "");
    items.push(trailing ? { label: match.label, href: match.href } : { label: match.label });
    if (trailing) items.push({ label: trailingCrumbLabel(trailing) });
  }

  return <Breadcrumbs items={items} className="2xl:mx-0 2xl:max-w-none" />;
}

// Bottom tab bar only fits a few items — these are the ones worth one tap;
// everything else on the desktop sidebar (including sign out, which had no
// mobile equivalent at all before) lives behind the "More" sheet instead.
const customerPrimaryItems = [accountNavItems[0], accountNavItems[2], accountNavItems[5]]; // Home, Orders, Wishlist
const adminPrimaryItems = [adminHomeItem, adminNavItems[0], adminNavItems[1]]; // Dashboard, Orders, Products

export function AccountBottomNav({ isAdmin = false }: { isAdmin?: boolean }) {
  const pathname = usePathname();
  const inAdmin = pathname?.startsWith("/admin") ?? false;
  const items = inAdmin ? adminPrimaryItems : customerPrimaryItems;
  return (
    <nav className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-background/95 backdrop-blur md:hidden">
      <ul className="flex items-stretch justify-around px-2 py-1">
        {items.map((item) => {
          const Icon = item.icon;
          const active = isActive(pathname ?? "", item);
          return (
            <li key={item.href} className="flex-1">
              <Link
                href={item.href}
                className={cn(
                  "flex min-h-11 min-w-11 flex-col items-center justify-center gap-0.5 rounded-md px-3 text-[11px] font-medium whitespace-nowrap transition-colors",
                  active ? "text-gold" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Icon className="h-4 w-4" />
                <span>{item.label}</span>
              </Link>
            </li>
          );
        })}
        <li className="flex-1">
          <AccountMoreMenu isAdmin={isAdmin} inAdmin={inAdmin} />
        </li>
      </ul>
    </nav>
  );
}
