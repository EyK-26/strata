import manifest from '../package.json' with { type: 'json' };

/** The create-strata release that renders these templates; the generated README records it. */
const STARTER_VERSION: string = manifest.version;

export { STARTER_VERSION };
