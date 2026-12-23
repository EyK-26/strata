import type { OpenApiJson, OpenApiSchema } from '../openapi/registeredRoute';

import type { FormRequest, FormRequestClass } from './formRequest';
import {
	paginatedResponse,
	type PaginatedResult,
	type PaginationQuery,
	parsePaginationQuery,
} from './pagination';

type Result<T> = T | Promise<T>;

type RequestClass<T> = FormRequestClass<FormRequest<T>> & { readonly schema: OpenApiSchema };

type Page<T> = { paginate(options: PaginationQuery): Promise<PaginatedResult<T>> };

/** Compile the five explicit API actions once. The kernel still owns auth, binding and preconditions. */
export function resourceController<T, Store, Update>(options: {
	resource: ((record: T) => OpenApiJson) & { readonly schema: OpenApiSchema };
	requests: { store: RequestClass<Store>; update: RequestClass<Update> };
	controller: {
		index(request: Request): Page<T>;
		store(values: NoInfer<Store>, request: Request): Result<T>;
		show(record: NoInfer<T>, request: Request): Result<T>;
		update(values: NoInfer<Update>, record: NoInfer<T>, request: Request): Result<T>;
		destroy(record: NoInfer<T>, request: Request): Result<void>;
	};
}) {
	const {
		controller,
		resource,
		requests: { store: StoreForm, update: UpdateForm },
	} = options;

	const headers = { 'Cache-Control': 'private, no-store' };

	const json = (record: T, status = 200) => Response.json(resource(record), { headers, status });

	const index = controller.index.bind(controller);

	const store = controller.store.bind(controller);

	const show = controller.show.bind(controller);

	const update = controller.update.bind(controller);

	const destroy = controller.destroy.bind(controller);

	return {
		controller: {
			async index(request: Request) {
				const query = parsePaginationQuery(request);

				const { data, meta } = await index(request).paginate(query);

				return paginatedResponse(
					data.map((item) => resource(item)),
					meta,
					{ headers },
				);
			},
			async store(request: Request) {
				return json(await store(await new StoreForm().validate(request), request), 201);
			},
			async show(request: Request, record: T) {
				return json(await show(record, request));
			},
			async update(request: Request, record: T) {
				return json(await update(await new UpdateForm().validate(request), record, request));
			},
			async destroy(request: Request, record: T) {
				await destroy(record, request);

				return new Response(null, { status: 204, headers });
			},
		},
		actions: {
			index: { openApi: { pagination: true, resource } },
			store: { openApi: { body: StoreForm, resource, status: 201 } },
			show: { etag: true, openApi: { resource } },
			update: { openApi: { body: UpdateForm, resource } },
			destroy: { openApi: { responses: { 204: { description: 'Record deleted' } } } },
		},
	};
}
