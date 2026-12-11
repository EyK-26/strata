for (const s of ['@getstrata/core', '@getstrata/core/database/model', '@getstrata/bootstrap/application', '@getstrata/bootstrap/routePlan']) {
  console.log(s, '->', import.meta.resolve(s));
}
