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

const page = (key: string, Body: () => React.ReactNode) =>
	function NiagaPage() {
		return <AdminPage page={key}>{() => <Body />}</AdminPage>;
	};

export const pages = {
	"/": page("today", TodayPage),
	"/orders": page("orders", OrdersPage),
	"/products": page("products", ProductsPage),
	"/returns": page("returns", ReturnsPage),
	"/vouchers": page("vouchers", VouchersPage),
	"/reports": page("reports", ReportsPage),
	"/fees": page("fees", FeesPage),
	"/settings": page("settings", SettingsPage),
};

export const widgets = {
	today: page("today", TodayWidget),
};

export default { pages, widgets };
