/* A tiny UMD library for the module bank e2e tests: defines the global Fixture. */
!function (root, factory) {
  "object" == typeof exports && "undefined" != typeof module ? (module.exports = factory()) : ((root = root || self).Fixture = factory());
}(this, function () {
  return { ok: true, shout: function (s) { return String(s).toUpperCase(); } };
});
