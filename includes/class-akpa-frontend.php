<?php
/**
 * Opt-in frontend accessibility helpers controlled by akpa_frontend_settings.
 *
 * All output is delivered through enqueued local files (public/css/frontend.css and
 * public/js/frontend.js). Nothing is printed inline, and nothing is loaded on WooCommerce
 * cart or checkout screens.
 *
 * @package A11yKite_PDF_Auditor
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Provides lightweight, non-intrusive opt-in accessibility improvements.
 */
class AKPA_Frontend {

	/**
	 * WordPress option key storing frontend helper settings.
	 *
	 * @var string
	 */
	const OPTION_NAME = 'akpa_frontend_settings';

	/**
	 * ID of the shared visually hidden "opens in a new tab" description element.
	 *
	 * @var string
	 */
	const NEW_TAB_DESC_ID = 'akpa-new-tab-desc';

	/**
	 * Cached resolved settings for the current request.
	 *
	 * @var array<string, bool>
	 */
	private $settings = array();

	/**
	 * Tracks whether data-akpa-config has been added to the frontend script tag.
	 *
	 * @var bool
	 */
	private $frontend_config_attached = false;

	/**
	 * Returns default boolean settings (all off by default).
	 *
	 * @return array<string, bool>
	 */
	public static function get_default_settings() {
		return array(
			'skip_link'       => false,
			'focus_outline'   => false,
			'new_tab_warning' => false,
		);
	}

	/**
	 * Reads and normalizes saved frontend helper settings.
	 *
	 * @return array<string, bool>
	 */
	public static function get_settings() {
		$defaults = self::get_default_settings();
		$stored   = get_option( self::OPTION_NAME, array() );

		if ( ! is_array( $stored ) ) {
			$stored = array();
		}

		$normalized = array();
		foreach ( $defaults as $key => $default_value ) {
			$normalized[ $key ] = isset( $stored[ $key ] ) ? (bool) $stored[ $key ] : $default_value;
		}

		return $normalized;
	}

	/**
	 * Registers frontend hooks only when not in wp-admin and at least one helper is enabled.
	 *
	 * @return void
	 */
	public function init() {
		if ( is_admin() ) {
			return;
		}

		$this->settings = self::get_settings();

		if ( ! $this->settings['skip_link'] && ! $this->settings['focus_outline'] && ! $this->settings['new_tab_warning'] ) {
			return;
		}

		add_action( 'wp_enqueue_scripts', array( $this, 'enqueue_assets' ) );

		if ( $this->settings['skip_link'] ) {
			add_action( 'wp_body_open', array( $this, 'render_skip_link' ), 1 );
		}

		if ( $this->settings['focus_outline'] ) {
			add_filter( 'body_class', array( $this, 'filter_body_class' ) );
		}
	}

	/**
	 * Whether the current request is a WooCommerce cart/checkout screen (classic, block, shortcode, or filtered).
	 *
	 * Must be called after the main query is parsed (wp_enqueue_scripts, wp_body_open, body_class).
	 *
	 * @return bool
	 */
	private function is_suppressed_context() {
		$suppressed = false;

		if (
			( function_exists( 'is_checkout' ) && is_checkout() )
			|| ( function_exists( 'is_cart' ) && is_cart() )
			|| ( function_exists( 'is_checkout_pay_page' ) && is_checkout_pay_page() )
			|| ( function_exists( 'is_order_received_page' ) && is_order_received_page() )
		) {
			$suppressed = true;
		}

		if ( ! $suppressed ) {
			$post = get_queried_object();
			if ( $post instanceof WP_Post ) {
				if ( function_exists( 'has_block' ) && ( has_block( 'woocommerce/cart', $post ) || has_block( 'woocommerce/checkout', $post ) ) ) {
					$suppressed = true;
				} elseif ( function_exists( 'has_shortcode' ) && ( has_shortcode( (string) $post->post_content, 'woocommerce_cart' ) || has_shortcode( (string) $post->post_content, 'woocommerce_checkout' ) ) ) {
					$suppressed = true;
				}
			}
		}

		/**
		 * Filters whether A11yKite frontend helpers should be suppressed on the current request.
		 *
		 * @param bool $suppressed Whether helpers are suppressed.
		 */
		return (bool) apply_filters( 'akpa_suppress_frontend_helpers', $suppressed );
	}

	/**
	 * Enqueues the local frontend stylesheet and script for enabled helpers without inline scripts.
	 *
	 * @return void
	 */
	public function enqueue_assets() {
		if ( $this->is_suppressed_context() ) {
			return;
		}

		wp_enqueue_style(
			'akpa-frontend',
			AKPA_PLUGIN_URL . 'public/css/frontend.css',
			array(),
			AKPA_VERSION
		);

		if ( ! $this->settings['skip_link'] && ! $this->settings['new_tab_warning'] ) {
			return;
		}

		add_filter( 'script_loader_tag', array( $this, 'add_frontend_config_attribute' ), 10, 2 );

		wp_enqueue_script(
			'akpa-frontend',
			AKPA_PLUGIN_URL . 'public/js/frontend.js',
			array(),
			AKPA_VERSION,
			array(
				'in_footer' => true,
				'strategy'  => 'defer',
			)
		);
	}

	/**
	 * Attaches CSP-safe configuration onto the enqueued frontend <script> tag via data-akpa-config.
	 *
	 * @param string $tag    Generated <script> HTML tag.
	 * @param string $handle Registered script handle.
	 * @return string
	 */
	public function add_frontend_config_attribute( $tag, $handle ) {
		if ( 'akpa-frontend' !== $handle || $this->frontend_config_attached || false !== strpos( $tag, 'data-akpa-config=' ) ) {
			return $tag;
		}

		$config_json = wp_json_encode(
			array(
				'skipLink'      => $this->settings['skip_link'] ? '1' : '',
				'newTabWarning' => $this->settings['new_tab_warning'] ? '1' : '',
				'newTabLabel'   => __( 'Opens in a new tab', 'a11ykite-pdf-auditor' ),
				'newTabDescId'  => self::NEW_TAB_DESC_ID,
			),
			JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES
		);

		if ( ! is_string( $config_json ) ) {
			$config_json = '{}';
		}

		if ( class_exists( 'WP_HTML_Tag_Processor' ) ) {
			$processor = new WP_HTML_Tag_Processor( $tag );
			if ( $processor->next_tag( 'SCRIPT' ) ) {
				$processor->set_attribute( 'data-akpa-config', $config_json );
				$this->frontend_config_attached = true;
				return $processor->get_updated_html();
			}
		}

		return $tag;
	}

	/**
	 * Adds a body class that scopes the optional focus outline stylesheet rules.
	 *
	 * @param array<int, string> $classes Existing body classes.
	 * @return array<int, string>
	 */
	public function filter_body_class( $classes ) {
		if ( ! is_array( $classes ) ) {
			$classes = array();
		}

		if ( ! $this->is_suppressed_context() ) {
			$classes[] = 'akpa-focus-outline';
		}

		return $classes;
	}

	/**
	 * Outputs an accessible skip-to-content link at the start of <body>.
	 *
	 * @return void
	 */
	public function render_skip_link() {
		if ( $this->is_suppressed_context() ) {
			return;
		}

		printf(
			'<a class="akpa-skip-link" href="#main">%s</a>' . "\n",
			esc_html__( 'Skip to main content', 'a11ykite-pdf-auditor' )
		);
	}
}
