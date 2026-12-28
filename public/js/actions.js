/* Small page actions shared by the admin, the store and the printable pages, kept out of inline
   onclick/onchange attributes so the Content-Security-Policy can forbid inline script.
   [data-print]: prints the page.  [data-autosubmit]: submits its form when changed. */
(function () {
  'use strict';
  document.addEventListener('click', function (e) {
    var el = e.target.closest && e.target.closest('[data-print]');
    if (el) { e.preventDefault(); window.print(); }
  });
  document.addEventListener('change', function (e) {
    var el = e.target.closest && e.target.closest('[data-autosubmit]');
    if (el && el.form) el.form.submit();
  });
})();
