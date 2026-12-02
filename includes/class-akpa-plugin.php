<?php
/**
 * Main admin controller for A11yKite — Media & PDF Accessibility Auditor.
 *
 * @package A11yKite_PDF_Auditor
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Registers the admin page, screen-scoped assets, and localized configuration.
 */
class AKPA_Plugin {

	/**
	 * Admin page slug.
	 *
	 * @var string
	 */
	const ADMIN_SLUG = 'a11ykite-pdf-auditor';

	/**
	 * Hook suffix returned by add_menu_page().
	 *
	 * @var string
	 */
	private $page_hook = '';

	/**
	 * Registers admin menu, asset enqueue, notices, and plugin action link hooks.
	 *
	 * @return void
	 */
	public function init() {
		add_action( 'admin_menu', array( $this, 'register_admin_menu' ) );
		add_action( 'admin_enqueue_scripts', array( $this, 'enqueue_admin_assets' ) );
		add_action( 'admin_notices', array( $this, 'render_admin_notices' ) );
		add_filter(
			'plugin_action_links_' . plugin_basename( AKPA_PLUGIN_FILE ),
			array( $this, 'add_plugin_action_links' )
		);
	}

	/**
	 * Adds the top-level A11yKite menu item for administrators.
	 *
	 * @return void
	 */
	public function register_admin_menu() {
		$this->page_hook = (string) add_menu_page(
			__( 'A11yKite — Media & PDF Accessibility Auditor', 'a11ykite-pdf-auditor' ),
			__( 'A11yKite', 'a11ykite-pdf-auditor' ),
			'manage_options',
			self::ADMIN_SLUG,
			array( $this, 'render_dashboard' ),
			'dashicons-universal-access-alt',
			80
		);
	}

	/**
	 * Enqueues admin CSS and bundled JS application strictly on the A11yKite admin screen.
	 *
	 * @param string $hook_suffix Current admin screen hook suffix.
	 * @return void
	 */
	public function enqueue_admin_assets( $hook_suffix ) {
		if ( '' === $this->page_hook || $hook_suffix !== $this->page_hook ) {
			return;
		}

		wp_enqueue_style(
			'akpa-admin-css',
			AKPA_PLUGIN_URL . 'admin/assets/css/admin.css',
			array(),
			AKPA_VERSION
		);

		wp_enqueue_script(
			'akpa-admin-app',
			AKPA_PLUGIN_URL . 'admin/assets/dist/admin-app.js',
			array( 'wp-i18n' ),
			AKPA_VERSION,
			true
		);

		wp_set_script_translations( 'akpa-admin-app', 'a11ykite-pdf-auditor' );
	}

	/**
	 * Builds the JSON-serializable runtime configuration passed via data-akpa-config.
	 *
	 * @return array<string, string>
	 */
	public function get_admin_config() {
		return array(
			'restUrl'   => esc_url_raw( rest_url( 'a11ykite/v1/' ) ),
			'nonce'     => wp_create_nonce( 'wp_rest' ),
			'siteUrl'   => esc_url_raw( home_url( '/' ) ),
			'assetsUrl' => esc_url_raw( AKPA_PLUGIN_URL . 'admin/assets/dist/' ),
			'cmapsUrl'  => esc_url_raw( AKPA_PLUGIN_URL . 'admin/assets/dist/cmaps/' ),
			'version'   => AKPA_VERSION,
		);
	}

	/**
	 * Shows an error notice when the audit table could not be created or verified.
	 *
	 * @return void
	 */
	public function render_admin_notices() {
		if ( ! current_user_can( 'manage_options' ) || AKPA_Storage::is_schema_ready() ) {
			return;
		}

		$screen = function_exists( 'get_current_screen' ) ? get_current_screen() : null;
		if ( ! ( $screen instanceof WP_Screen ) ) {
			return;
		}

		if ( 'plugins' !== $screen->id && $screen->id !== $this->page_hook ) {
			return;
		}

		printf(
			'<div class="notice notice-error"><p>%s</p></div>',
			esc_html__( 'A11yKite could not create its database table, so audit results cannot be saved yet. Reload this page to retry, or deactivate and reactivate the plugin. If the problem continues, check that your database user may create tables.', 'a11ykite-pdf-auditor' )
		);
	}

	/**
	 * Adds a quick link to the A11yKite dashboard on the Plugins list table.
	 *
	 * @param array<int, string> $links Existing action links.
	 * @return array<int, string>
	 */
	public function add_plugin_action_links( array $links ) {
		$dashboard_url = admin_url( 'admin.php?page=' . self::ADMIN_SLUG );
		$custom_link   = sprintf(
			'<a href="%s">%s</a>',
			esc_url( $dashboard_url ),
			esc_html__( 'Audit Dashboard', 'a11ykite-pdf-auditor' )
		);

		array_unshift( $links, $custom_link );
		return $links;
	}

	/**
	 * Renders the dashboard DOM shell template.
	 *
	 * @return void
	 */
	public function render_dashboard() {
		if ( ! current_user_can( 'manage_options' ) ) {
			wp_die( esc_html__( 'You do not have sufficient permissions to access this page.', 'a11ykite-pdf-auditor' ) );
		}

		$akpa_config_json = wp_json_encode( $this->get_admin_config(), JSON_UNESCAPED_SLASHES );
		if ( ! is_string( $akpa_config_json ) ) {
			$akpa_config_json = '{}';
		}

		require AKPA_PLUGIN_DIR . 'admin/views/dashboard.php';
	}
}
