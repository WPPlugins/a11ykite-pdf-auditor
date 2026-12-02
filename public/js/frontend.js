/**
 * A11yKite opt-in frontend helpers.
 * Enqueued only when "skip link" or "new tab warning" is enabled, and never on WooCommerce cart/checkout.
 */
(function () {
	'use strict';

	function readConfig() {
		var rawAttr = '';
		if (document.currentScript && typeof document.currentScript.getAttribute === 'function') {
			rawAttr = document.currentScript.getAttribute('data-akpa-config') || '';
		}
		if (!rawAttr) {
			var scriptEl = document.querySelector('script[data-akpa-config]');
			if (scriptEl) {
				rawAttr = scriptEl.getAttribute('data-akpa-config') || '';
			}
		}
		if (rawAttr) {
			try {
				var parsed = JSON.parse(rawAttr);
				if (parsed && typeof parsed === 'object') {
					return parsed;
				}
			} catch (e) {
				// fall through to window.akpaFrontend
			}
		}
		return window.akpaFrontend || {};
	}

	var config = readConfig();

	function onReady(callback) {
		if (document.readyState === 'loading') {
			document.addEventListener('DOMContentLoaded', callback);
		} else {
			callback();
		}
	}

	function initSkipLink() {
		var skip = document.querySelector('.akpa-skip-link');
		if (!skip || skip.getAttribute('data-akpa-bound') === '1') {
			return;
		}
		skip.setAttribute('data-akpa-bound', '1');

		skip.addEventListener('click', function (event) {
			var target =
				document.getElementById('main') ||
				document.querySelector('main, [role="main"], #content, #primary');

			if (!target) {
				return;
			}

			if (!target.hasAttribute('tabindex')) {
				target.setAttribute('tabindex', '-1');
			}

			event.preventDefault();
			target.focus();

			if (typeof target.scrollIntoView === 'function') {
				target.scrollIntoView();
			}
		});
	}

	function getSharedDescription(baseId) {
		var existingOwned = document.querySelector('span[data-akpa-owned="1"]');
		if (existingOwned && existingOwned.id) {
			return existingOwned;
		}

		var candidate = baseId || 'akpa-new-tab-desc';
		var suffix = 0;
		var existing = document.getElementById(candidate);
		while (existing && existing.getAttribute('data-akpa-owned') !== '1') {
			suffix += 1;
			candidate = (baseId || 'akpa-new-tab-desc') + '-' + suffix;
			existing = document.getElementById(candidate);
		}

		if (existing) {
			return existing;
		}

		var desc = document.createElement('span');
		desc.id = candidate;
		desc.setAttribute('data-akpa-owned', '1');
		desc.className = 'screen-reader-text akpa-sr-only';
		desc.textContent = config.newTabLabel || '';
		document.body.appendChild(desc);
		return desc;
	}

	function initNewTabWarning() {
		var links = document.querySelectorAll('a[target="_blank"]');
		if (!links.length) {
			return;
		}

		var desc = getSharedDescription(config.newTabDescId || 'akpa-new-tab-desc');
		var descId = desc.id;

		for (var i = 0; i < links.length; i++) {
			var link = links[i];

			// Preserve existing aria-describedby references and avoid duplicates without modifying rel/opener behavior.
			var ids = (link.getAttribute('aria-describedby') || '')
				.split(/\s+/)
				.filter(Boolean);

			if (ids.indexOf(descId) === -1) {
				ids.push(descId);
				link.setAttribute('aria-describedby', ids.join(' '));
			}
		}
	}

	onReady(function () {
		if (config.skipLink === '1') {
			initSkipLink();
		}

		if (config.newTabWarning === '1') {
			initNewTabWarning();
		}
	});
})();
