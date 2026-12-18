export { CORE_VIEW_RENDERER_TOKEN, CORE_WEB_ERROR_VIEW_TOKEN } from '@getstrata/core/view/tokens';
export {
	htmlResponse,
	redirectResponse,
	rssResponse,
	textResponse,
	xmlResponse,
} from './htmlResponse';
export type { PageRenderer, ViewEngine } from './viewEngine';
export type {
	NamespacedViewPages,
	NamespacedViewRenderer,
	ViewNamespaceOptions,
	ViewPageName,
	ViewPages,
	ViewRenderArgs,
	ViewResponseOptions,
} from './viewRenderer';
export { ViewRenderer } from './viewRenderer';
export type { WebErrorView, WebErrorViewInput, WebErrorViewOptions } from './webErrorView';
export {
	createWebErrorView,
	errorTemplateName,
	htmlErrorResponse,
	notFoundHtmlResponse,
	renderKernelErrorChrome,
	renderWebErrorHtml,
} from './webErrorView';
export type {
	WebLayoutAuthUser,
	WebLayoutData,
	WebLayoutDataOptions,
	WebLayoutUserKey,
} from './webLayoutData';
export { createWebLayoutDataResolver, resolveWebLayoutData } from './webLayoutData';
