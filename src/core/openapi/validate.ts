import type { OpenApiSpec } from './generator';
import type { OpenApiOperation } from './registeredRoute';

function validateOpenApiSpec(spec: OpenApiSpec): string[] {
	const errors: string[] = [];

	if (!spec.openapi.startsWith('3.')) {
		errors.push('OpenAPI version must be 3.x.');
	}

	if (Object.keys(spec.paths).length === 0) {
		errors.push('OpenAPI spec must include at least one path.');
	}

	const operationIds = new Set<string>();

	for (const [path, methods] of Object.entries(spec.paths)) {
		if (!path.startsWith('/')) {
			errors.push(`Path must start with '/': ${path}`);
		}

		const pathParameters = new Set(Array.from(path.matchAll(/\{([^{}]+)\}/g), (match) => match[1]));

		for (const [method, operation] of Object.entries(methods)) {
			const details = operation as OpenApiOperation;

			const label = `${method.toUpperCase()} ${path}`;

			const seen = new Set<string>();

			const missing = new Set(pathParameters);

			for (const parameter of details.parameters ?? []) {
				const identity = `${parameter.in}:${parameter.in === 'header' ? parameter.name.toLowerCase() : parameter.name}`;

				if (seen.has(identity)) {
					errors.push(`Duplicate parameter ${parameter.name} on ${label}.`);
				}

				seen.add(identity);

				if (parameter.in === 'path') {
					missing.delete(parameter.name);

					if (!parameter.required || !pathParameters.has(parameter.name)) {
						errors.push(`Path parameter ${parameter.name} must be required and match ${path}.`);
					}
				}
			}

			for (const name of missing) {
				errors.push(`Operation ${label} is missing path parameter ${name}.`);
			}

			if (!Object.keys(details.responses ?? {}).length) {
				errors.push(`Operation ${label} is missing responses.`);
			}

			if (details.requestBody && !Object.keys(details.requestBody.content ?? {}).length) {
				errors.push(`Request body on ${label} is missing content.`);
			}

			if (details.operationId !== undefined) {
				if (typeof details.operationId !== 'string' || !details.operationId.trim()) {
					errors.push(`OperationId on ${label} must be a non-empty string.`);
				} else if (operationIds.has(details.operationId)) {
					errors.push(`Duplicate operationId ${details.operationId} on ${label}.`);
				} else {
					operationIds.add(details.operationId);
				}
			}

			for (const requirement of details.security ?? []) {
				for (const name of Object.keys(requirement)) {
					if (!Object.hasOwn(spec.components.securitySchemes, name)) {
						errors.push(`Unknown security scheme ${name} on ${label}.`);
					}
				}
			}
		}
	}

	return errors;
}

export { validateOpenApiSpec };
