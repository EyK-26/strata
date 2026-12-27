import { createServiceToken } from '../contracts/token';

import type { ViewRenderer } from './viewRenderer';
import type { WebErrorView } from './webErrorView';

const CORE_VIEW_RENDERER_TOKEN = createServiceToken<ViewRenderer>('core.viewRenderer');

const CORE_WEB_ERROR_VIEW_TOKEN = createServiceToken<WebErrorView>('core.webErrorView');

export { CORE_VIEW_RENDERER_TOKEN, CORE_WEB_ERROR_VIEW_TOKEN };
