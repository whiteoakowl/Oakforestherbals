/* Offline page: retry button, and reload automatically when the connection comes back. */
document.getElementById('retry').addEventListener('click', function () { location.reload(); });
window.addEventListener('online', function () { location.reload(); });
