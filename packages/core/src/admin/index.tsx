/**
 * Admin entry (`emdash-niaga-commerce/admin`). EmDash mounts `pages[path]` at /_emdash/admin/plugins/niaga-commerce<path>
 * and `widgets[id]` on its dashboard. Every page checks the commerce role through AdminPage before it renders.
 */
import { FeesPage } from "./fees.js";
import { OrdersPage, TodayPage, TodayWidget } from "./orders.js";
import { ProductsPage } from "./products.js";
import { ReportsPage } from "./reports.js";
import { ReturnsPage } from "./returns.js";
import { SettingsPage } from "./settings.js";
import { AdminPage } from "./ui.js";
import { VouchersPage } from "./vouchers.js";
import type { ReactElement, ReactNode } from "react";

/** An admin page or widget component as EmDash mounts it. Named, so consumers' declaration builds never infer JSX types. */
export type AdminComponent = () => ReactElement;

const page = (key: string, Body: () => ReactNode): AdminComponent =>
	function NiagaPage() {
		return <AdminPage page={key}>{() => <Body />}</AdminPage>;
	};

export const pages: Record<string, AdminComponent> = {
	"/": page("today", TodayPage),
	"/orders": page("orders", OrdersPage),
	"/products": page("products", ProductsPage),
	"/returns": page("returns", ReturnsPage),
	"/vouchers": page("vouchers", VouchersPage),
	"/reports": page("reports", ReportsPage),
	"/fees": page("fees", FeesPage),
	"/settings": page("settings", SettingsPage),
};

export const widgets: Record<string, AdminComponent> = {
	today: page("today", TodayWidget),
};

const admin: { pages: Record<string, AdminComponent>; widgets: Record<string, AdminComponent> } = { pages, widgets };

export default admin;
