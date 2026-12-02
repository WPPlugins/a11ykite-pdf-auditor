<?php
/**
 * Plugin Name:       A11yKite — Media & PDF Accessibility Auditor
 * Plugin URI:        https://a11ykite.pages.dev/
 * Description:       Client-side WCAG 2.2 page scanner, Media Library PDF tag auditor, and missing alt text editor. Automated checks cannot detect all WCAG 2.2 criteria and do not constitute legal certification.
 * Version:           1.0.1
 * Requires at least: 6.4
 * Requires PHP:      8.0
 * Author:            A11yKite Contributors
 * Author URI:        https://a11ykite.pages.dev/
 * License:           GPL-2.0-or-later
 * License URI:       https://www.gnu.org/licenses/gpl-2.0.html
 * Text Domain:       a11ykite-pdf-auditor
 *
 * @package A11yKite_PDF_Auditor
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

if ( ! defined( 'AKPA_VERSION' ) ) {
	define( 'AKPA_VERSION', '1.0.1' );
}

if ( ! defined( 'AKPA_PLUGIN_FILE' ) ) {
	define( 'AKPA_PLUGIN_FILE', __FILE__ );
}

if ( ! defined( 'AKPA_PLUGIN_DIR' ) ) {
	define( 'AKPA_PLUGIN_DIR', plugin_dir_path( __FILE__ ) );
}

if ( ! defined( 'AKPA_PLUGIN_URL' ) ) {
	define( 'AKPA_PLUGIN_URL', plugin_dir_url( __FILE__ ) );
}

require_once AKPA_PLUGIN_DIR . 'includes/class-akpa-storage.php';
require_once AKPA_PLUGIN_DIR . 'includes/class-akpa-frontend.php';
require_once AKPA_PLUGIN_DIR . 'includes/class-akpa-rest-api.php';
require_once AKPA_PLUGIN_DIR . 'includes/class-akpa-plugin.php';

register_activation_hook( __FILE__, array( 'AKPA_Storage', 'activate' ) );

/**
 * Boots plugin components once WordPress plugins are loaded.
 *
 * Translations are loaded automatically by WordPress (6.4+ and WordPress.org language packs),
 * so no manual textdomain loading is required.
 *
 * @return void
 */
function akpa_boot() {
	AKPA_Storage::maybe_upgrade();

	$plugin = new AKPA_Plugin();
	$plugin->init();

	$rest_api = new AKPA_Rest_Api();
	$rest_api->init();

	$frontend = new AKPA_Frontend();
	$frontend->init();
}
add_action( 'plugins_loaded', 'akpa_boot' );
