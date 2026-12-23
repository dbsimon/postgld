(function() {
    var ASSET_VERSION = '4l-20261223';
    window.__postgldAssetVersion = ASSET_VERSION;
    var appScripts = [
        'sync-utils.js',
        'remark-parser.js',
        'data-model.js',
        'validation-engine.js',
        'as-of-date-engine.js',
        'audit-trail.js',
        'app.js'
    ];
    var scriptPromises = {};
    var moduleLoadPromise = null;
    var bootstrapUnlock;

    function loadScript(src, ordered) {
        if (scriptPromises[src]) return scriptPromises[src];
        scriptPromises[src] = new Promise(function(resolve, reject) {
            var script = document.createElement('script');
            script.src = /^https?:\/\//.test(src) ? src : src + '?v=' + ASSET_VERSION;
            // async=false: downloads in parallel, executes in insertion order.
            script.async = !ordered;
            script.onload = resolve;
            script.onerror = function() {
                delete scriptPromises[src];
                reject(new Error('無法載入 ' + src));
            };
            document.head.appendChild(script);
        });
        return scriptPromises[src];
    }

    function showLoadError(message) {
        moduleLoadPromise = null;
        var input = document.getElementById('pagePasswordInput');
        var button = document.querySelector('#passwordOverlay button');
        var status = document.getElementById('loginStatus');
        var error = document.getElementById('passwordError');
        if (input) input.disabled = false;
        if (button) button.disabled = false;
        if (status) status.classList.add('hidden');
        if (error) {
            error.textContent = message || '系統載入失敗，請檢查網絡後重試。';
            error.classList.remove('hidden');
        }
    }

    bootstrapUnlock = function() {
        var input = document.getElementById('pagePasswordInput');
        var error = document.getElementById('passwordError');
        var status = document.getElementById('loginStatus');
        var button = document.querySelector('#passwordOverlay button');
        var saved = localStorage.getItem('sys_page_pwd');

        if (!saved) {
            saved = '1234';
            localStorage.setItem('sys_page_pwd', saved);
        }
        if (!localStorage.getItem('sys_admin_pwd')) {
            localStorage.setItem('sys_admin_pwd', 'Simon123');
        }

        if (!input || (input.value.trim() !== 'RESET' && input.value.trim() !== saved)) {
            if (error) {
                error.textContent = '密碼錯誤，請重試';
                error.classList.remove('hidden');
            }
            return Promise.resolve(false);
        }

        if (error) error.classList.add('hidden');
        if (status) {
            status.textContent = '密碼正確，正在載入系統…';
            status.classList.remove('hidden');
        }
        if (input) input.disabled = true;
        if (button) button.disabled = true;

        if (!moduleLoadPromise) {
            // Tailwind styles the main workspace, but the login screen has local CSS.
            // Do not make authentication wait for this optional remote script.
            loadScript('https://cdn.tailwindcss.com').catch(function() {});
            moduleLoadPromise = (async function() {
                var appReadyPromise = new Promise(function(resolve) {
                    window.__postgldAppInitComplete = resolve;
                });
                var timeoutId;
                try {
                    await Promise.all(appScripts.map(function(src) {
                        return loadScript(src, true);
                    }));
                    await Promise.race([
                        appReadyPromise,
                        new Promise(function(_, reject) {
                            timeoutId = setTimeout(function() {
                                reject(new Error('登入模組初始化逾時'));
                            }, 15000);
                        })
                    ]);
                } finally {
                    if (timeoutId) clearTimeout(timeoutId);
                }
            })();
        }

        return moduleLoadPromise.then(function() {
            delete window.__postgldAppInitComplete;
            if (typeof window.unlockPage === 'function' && window.unlockPage !== bootstrapUnlock) {
                window.unlockPage();
                return true;
            }
            throw new Error('登入模組未完成初始化');
        }).catch(function(err) {
            console.error('Postgld startup error:', err);
            delete window.__postgldAppInitComplete;
            showLoadError('系統載入失敗，請檢查網絡後重試。');
            return false;
        });
    };

    window.unlockPage = bootstrapUnlock;

    if (!localStorage.getItem('sys_page_pwd')) {
        localStorage.setItem('sys_page_pwd', '1234');
    }
    if (!localStorage.getItem('sys_admin_pwd')) {
        localStorage.setItem('sys_admin_pwd', 'Simon123');
    }
})();
