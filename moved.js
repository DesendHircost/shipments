'use strict'
try { localStorage.removeItem('hc-monitor-drive-cache-v1') } catch {}
history.replaceState(null, '', location.pathname)
location.replace('./portal/')
