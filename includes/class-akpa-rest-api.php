<?php
/**
 * REST API endpoints for A11yKite — Media & PDF Accessibility Auditor.
 *
 * @package A11yKite_PDF_Auditor
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Registers and handles all a11ykite/v1 REST endpoints.
 */
class AKPA_Rest_Api {

	/**
	 * REST API namespace.
	 *
	 * @var string
	 */
	const REST_NAMESPACE = 'a11ykite/v1';

	/**
	 * Maximum number of rows returned by a single CSV export.
	 *
	 * @var int
	 */
	const EXPORT_LIMIT = 5000;

	/**
	 * Number of rows read from the database per export batch.
	 *
	 * @var int
	 */
	const EXPORT_BATCH = 500;

	/**
	 * Maximum stored JSON size (summary + details) per audit, in bytes.
	 *
	 * @var int
	 */
	const MAX_STORED_BYTES = 65536;

	/**
	 * Maximum raw JSON size accepted per summary/details container before sanitization.
	 *
	 * @var int
	 */
	const MAX_RAW_BYTES = 262144;

	/**
	 * Maximum raw HTTP request body size accepted by POST /audits before JSON parsing.
	 *
	 * @var int
	 */
	const MAX_REQUEST_BYTES = 327680;

	/**
	 * Maximum characters kept for any stored string value.
	 *
	 * @var int
	 */
	const MAX_STRING_LENGTH = 1000;

	/**
	 * Maximum nesting depth accepted for summary/details.
	 *
	 * @var int
	 */
	const MAX_DEPTH = 8;

	/**
	 * Maximum total nested array elements inspected across a container.
	 *
	 * @var int
	 */
	const MAX_TOTAL_NODES = 4000;

	/**
	 * Maximum top-level keys accepted in an audit summary.
	 *
	 * @var int
	 */
	const MAX_SUMMARY_KEYS = 50;

	/**
	 * Maximum top-level entries accepted in audit details.
	 *
	 * @var int
	 */
	const MAX_DETAILS_ITEMS = 500;

	/**
	 * Maximum selectors / nodes retained per violation.
	 *
	 * @var int
	 */
	const MAX_LIST_ITEMS = 10;

	/**
	 * Keys that carry raw DOM markup or logged-in page content and are never stored.
	 *
	 * @var array<int, string>
	 */
	const BLOCKED_DETAIL_KEYS = array( 'html', 'failuresummary', 'outerhtml', 'innerhtml', 'relatednodes', 'any', 'all', 'none', 'checks' );

	/**
	 * Registers hooks for REST route initialization and pre-dispatch size checks.
	 *
	 * @return void
	 */
	public function init() {
		add_action( 'rest_api_init', array( $this, 'register_routes' ) );
		add_filter( 'rest_pre_dispatch', array( $this, 'enforce_request_body_limit' ), 10, 3 );
	}

	/**
	 * Rejects oversized POST /audits bodies before parameter decoding/validation work runs.
	 *
	 * @param mixed           $result  Pre-dispatch short-circuit value.
	 * @param WP_REST_Server  $server  REST server instance.
	 * @param WP_REST_Request $request Incoming request.
	 * @return mixed
	 */
	public function enforce_request_body_limit( $result, $server, $request ) {
		if ( null !== $result || ! ( $request instanceof WP_REST_Request ) ) {
			return $result;
		}

		if ( '/' . self::REST_NAMESPACE . '/audits' === $request->get_route() ) {
			$raw_body = $request->get_body();
			if ( is_string( $raw_body ) && strlen( $raw_body ) > self::MAX_REQUEST_BYTES ) {
				return new WP_Error(
					'akpa_payload_too_large',
					__( 'The audit request body exceeds the maximum allowed size.', 'a11ykite-pdf-auditor' ),
					array( 'status' => 413 )
				);
			}
		}

		return $result;
	}

	/**
	 * Enforces manage_options capability on all plugin REST endpoints.
	 *
	 * @return bool|WP_Error
	 */
	public function check_permissions() {
		if ( ! current_user_can( 'manage_options' ) ) {
			return new WP_Error(
				'akpa_rest_forbidden',
				__( 'You do not have permission to manage A11yKite audits.', 'a11ykite-pdf-auditor' ),
				array( 'status' => rest_authorization_required_code() )
			);
		}

		return true;
	}

	/**
	 * Registers all REST routes under a11ykite/v1.
	 *
	 * @return void
	 */
	public function register_routes() {
		register_rest_route(
			self::REST_NAMESPACE,
			'/items',
			array(
				'methods'             => WP_REST_Server::READABLE,
				'callback'            => array( $this, 'get_items' ),
				'permission_callback' => array( $this, 'check_permissions' ),
				'args'                => array(
					'type'     => array(
						'type'              => 'string',
						'default'           => 'post_page',
						'enum'              => array( 'post_page', 'media_pdf', 'media_image' ),
						'validate_callback' => 'rest_validate_request_arg',
						'sanitize_callback' => 'sanitize_key',
					),
					'page'     => array(
						'type'              => 'integer',
						'default'           => 1,
						'minimum'           => 1,
						'validate_callback' => array( $this, 'validate_positive_int' ),
						'sanitize_callback' => array( $this, 'sanitize_page' ),
					),
					'per_page' => array(
						'type'              => 'integer',
						'default'           => 50,
						'minimum'           => 1,
						'maximum'           => 100,
						'validate_callback' => array( $this, 'validate_per_page' ),
						'sanitize_callback' => array( $this, 'sanitize_per_page' ),
					),
				),
			)
		);

		register_rest_route(
			self::REST_NAMESPACE,
			'/audits',
			array(
				'methods'             => WP_REST_Server::CREATABLE,
				'callback'            => array( $this, 'save_audit' ),
				'permission_callback' => array( $this, 'check_permissions' ),
				'args'                => array(
					'object_id'   => array(
						'required'          => true,
						'type'              => 'integer',
						'minimum'           => 1,
						'validate_callback' => array( $this, 'validate_positive_int' ),
						'sanitize_callback' => 'absint',
					),
					'object_type' => array(
						'required'          => true,
						'type'              => 'string',
						'enum'              => array( 'page', 'pdf' ),
						'validate_callback' => 'rest_validate_request_arg',
						'sanitize_callback' => 'sanitize_key',
					),
					'status'      => array(
						'required'          => true,
						'type'              => 'string',
						'enum'              => array( 'pass', 'warning', 'fail', 'error' ),
						'validate_callback' => 'rest_validate_request_arg',
						'sanitize_callback' => 'sanitize_key',
					),
					'summary'     => array(
						'required'          => false,
						'default'           => array(),
						'validate_callback' => array( $this, 'validate_summary_payload' ),
					),
					'details'     => array(
						'required'          => false,
						'default'           => array(),
						'validate_callback' => array( $this, 'validate_details_payload' ),
					),
				),
			)
		);

		register_rest_route(
			self::REST_NAMESPACE,
			'/media/alt',
			array(
				'methods'             => WP_REST_Server::CREATABLE,
				'callback'            => array( $this, 'update_media_alt' ),
				'permission_callback' => array( $this, 'check_permissions' ),
				'args'                => array(
					'attachment_id'     => array(
						'required'          => true,
						'type'              => 'integer',
						'minimum'           => 1,
						'validate_callback' => array( $this, 'validate_positive_int' ),
						'sanitize_callback' => 'absint',
					),
					'alt_text'          => array(
						'required'          => true,
						'type'              => 'string',
						'validate_callback' => array( $this, 'validate_alt_text' ),
						'sanitize_callback' => 'sanitize_text_field',
					),
					'expected_alt_text' => array(
						'required'          => false,
						'type'              => 'string',
						'validate_callback' => array( $this, 'validate_alt_text' ),
						'sanitize_callback' => 'sanitize_text_field',
					),
				),
			)
		);

		register_rest_route(
			self::REST_NAMESPACE,
			'/settings',
			array(
				array(
					'methods'             => WP_REST_Server::READABLE,
					'callback'            => array( $this, 'get_settings' ),
					'permission_callback' => array( $this, 'check_permissions' ),
				),
				array(
					'methods'             => WP_REST_Server::CREATABLE,
					'callback'            => array( $this, 'update_settings' ),
					'permission_callback' => array( $this, 'check_permissions' ),
					'args'                => array(
						'skip_link'       => array(
							'type'              => 'boolean',
							'validate_callback' => array( $this, 'validate_strict_boolean' ),
							'sanitize_callback' => 'rest_sanitize_boolean',
						),
						'focus_outline'   => array(
							'type'              => 'boolean',
							'validate_callback' => array( $this, 'validate_strict_boolean' ),
							'sanitize_callback' => 'rest_sanitize_boolean',
						),
						'new_tab_warning' => array(
							'type'              => 'boolean',
							'validate_callback' => array( $this, 'validate_strict_boolean' ),
							'sanitize_callback' => 'rest_sanitize_boolean',
						),
						'expected'        => array(
							'required'          => false,
							'type'              => 'object',
							'validate_callback' => array( $this, 'validate_expected_settings' ),
						),
					),
				),
			)
		);

		register_rest_route(
			self::REST_NAMESPACE,
			'/export',
			array(
				'methods'             => WP_REST_Server::READABLE,
				'callback'            => array( $this, 'export_csv' ),
				'permission_callback' => array( $this, 'check_permissions' ),
				'args'                => array(
					'scope' => array(
						'type'              => 'string',
						'default'           => 'pages',
						'enum'              => array( 'pages', 'pdfs', 'images' ),
						'validate_callback' => 'rest_validate_request_arg',
						'sanitize_callback' => 'sanitize_key',
					),
				),
			)
		);
	}

	/* ---------------------------------------------------------------------
	 * Argument validation & sanitization callbacks.
	 * ------------------------------------------------------------------ */

	/**
	 * Builds a 400 invalid-parameter error.
	 *
	 * @param string $message Translated message.
	 * @return WP_Error
	 */
	private function invalid_param( $message ) {
		return new WP_Error(
			'rest_invalid_param',
			$message,
			array( 'status' => 400 )
		);
	}

	/**
	 * Strictly validates a positive integer (int, or digit-only string from a query string).
	 *
	 * @param mixed $value Raw parameter value.
	 * @return true|WP_Error
	 */
	public function validate_positive_int( $value ) {
		$int = 0;

		if ( is_int( $value ) ) {
			$int = $value;
		} elseif ( is_string( $value ) && 1 === preg_match( '/^[0-9]+$/', $value ) ) {
			$int = (int) $value;
		}

		if ( $int >= 1 ) {
			return true;
		}

		return $this->invalid_param( __( 'Value must be a positive integer.', 'a11ykite-pdf-auditor' ) );
	}

	/**
	 * Strictly validates per_page (positive integer <= 100).
	 *
	 * @param mixed $value Raw parameter value.
	 * @return true|WP_Error
	 */
	public function validate_per_page( $value ) {
		$int_check = $this->validate_positive_int( $value );
		if ( is_wp_error( $int_check ) ) {
			return $int_check;
		}

		if ( (int) $value > 100 ) {
			return $this->invalid_param( __( 'per_page must be 100 or fewer.', 'a11ykite-pdf-auditor' ) );
		}

		return true;
	}

	/**
	 * Strictly validates boolean-like values (true/false, 1/0, "1"/"0", "true"/"false").
	 *
	 * @param mixed $value Raw parameter value.
	 * @return true|WP_Error
	 */
	public function validate_strict_boolean( $value ) {
		if ( is_bool( $value ) || in_array( $value, array( 0, 1, '0', '1', 'true', 'false' ), true ) ) {
			return true;
		}

		return $this->invalid_param( __( 'Value must be a boolean.', 'a11ykite-pdf-auditor' ) );
	}

	/**
	 * Validates the optimistic concurrency `expected` settings map.
	 *
	 * @param mixed $value Raw parameter value.
	 * @return true|WP_Error
	 */
	public function validate_expected_settings( $value ) {
		if ( ! is_array( $value ) ) {
			return $this->invalid_param( __( 'expected settings must be an object.', 'a11ykite-pdf-auditor' ) );
		}

		$allowed = array_keys( AKPA_Frontend::get_default_settings() );
		foreach ( $value as $key => $item_val ) {
			if ( ! in_array( $key, $allowed, true ) ) {
				return $this->invalid_param( __( 'Unknown setting key in expected.', 'a11ykite-pdf-auditor' ) );
			}

			$bool_check = $this->validate_strict_boolean( $item_val );
			if ( is_wp_error( $bool_check ) ) {
				return $bool_check;
			}
		}

		return true;
	}

	/**
	 * Validates alt text is a string within a sane length.
	 *
	 * @param mixed $value Raw parameter value.
	 * @return true|WP_Error
	 */
	public function validate_alt_text( $value ) {
		if ( ! is_string( $value ) ) {
			return $this->invalid_param( __( 'alt_text must be a string.', 'a11ykite-pdf-auditor' ) );
		}

		if ( mb_strlen( $value, 'UTF-8' ) > 1000 ) {
			return $this->invalid_param( __( 'alt_text must be 1000 characters or fewer.', 'a11ykite-pdf-auditor' ) );
		}

		return true;
	}

	/**
	 * Validates the audit summary container.
	 *
	 * @param mixed $value Raw parameter value.
	 * @return true|WP_Error
	 */
	public function validate_summary_payload( $value ) {
		return $this->validate_audit_container( $value, self::MAX_SUMMARY_KEYS, 'summary' );
	}

	/**
	 * Validates the audit details container and each inner entry's element types.
	 *
	 * @param mixed $value Raw parameter value.
	 * @return true|WP_Error
	 */
	public function validate_details_payload( $value ) {
		$container_ok = $this->validate_audit_container( $value, self::MAX_DETAILS_ITEMS, 'details' );
		if ( is_wp_error( $container_ok ) ) {
			return $container_ok;
		}

		if ( ! empty( $value ) && array_keys( $value ) !== range( 0, count( $value ) - 1 ) ) {
			return $this->invalid_param( __( 'details must be a sequential array.', 'a11ykite-pdf-auditor' ) );
		}

		$string_fields = array( 'id', 'code', 'type', 'impact', 'severity', 'help', 'title', 'description', 'helpUrl', 'remediation', 'remediationTip' );
		$list_fields   = array( 'selectors', 'tags', 'wcagCriteria' );

		foreach ( $value as $item ) {
			if ( ! is_array( $item ) || ( ! empty( $item ) && array_keys( $item ) === range( 0, count( $item ) - 1 ) ) ) {
				return $this->invalid_param( __( 'Each entry in details must be an object.', 'a11ykite-pdf-auditor' ) );
			}

			foreach ( $string_fields as $field ) {
				if ( array_key_exists( $field, $item ) && null !== $item[ $field ] && ! is_scalar( $item[ $field ] ) ) {
					/* translators: %s: detail field name. */
					return $this->invalid_param( sprintf( __( 'details.%s must be a scalar string.', 'a11ykite-pdf-auditor' ), $field ) );
				}
			}

			foreach ( $list_fields as $field ) {
				if ( array_key_exists( $field, $item ) ) {
					if ( ! is_array( $item[ $field ] ) ) {
						/* translators: %s: detail field name. */
						return $this->invalid_param( sprintf( __( 'details.%s must be an array.', 'a11ykite-pdf-auditor' ), $field ) );
					}
					foreach ( $item[ $field ] as $list_entry ) {
						if ( null !== $list_entry && ! is_scalar( $list_entry ) ) {
							/* translators: %s: detail field name. */
							return $this->invalid_param( sprintf( __( 'Entries in details.%s must be strings.', 'a11ykite-pdf-auditor' ), $field ) );
						}
					}
				}
			}
		}

		return true;
	}

	/**
	 * Validates type, entry count, nesting depth, global element budget, and raw size.
	 *
	 * @param mixed  $value     Raw parameter value.
	 * @param int    $max_items Maximum top-level entries.
	 * @param string $label     Parameter name for messages.
	 * @return true|WP_Error
	 */
	private function validate_audit_container( $value, $max_items, $label ) {
		if ( ! is_array( $value ) ) {
			/* translators: %s: parameter name. */
			return $this->invalid_param( sprintf( __( '%s must be an object or array.', 'a11ykite-pdf-auditor' ), $label ) );
		}

		if ( count( $value ) > $max_items ) {
			/* translators: %s: parameter name. */
			return $this->invalid_param( sprintf( __( '%s contains too many entries.', 'a11ykite-pdf-auditor' ), $label ) );
		}

		$visited = 0;
		$limits  = $this->inspect_array_limits( $value, 1, $visited );
		if ( $limits['depth_exceeded'] ) {
			/* translators: %s: parameter name. */
			return $this->invalid_param( sprintf( __( '%s is nested too deeply.', 'a11ykite-pdf-auditor' ), $label ) );
		}

		if ( $limits['nodes_exceeded'] ) {
			/* translators: %s: parameter name. */
			return $this->invalid_param( sprintf( __( '%s contains too many nested elements.', 'a11ykite-pdf-auditor' ), $label ) );
		}

		$encoded = wp_json_encode( $value, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES );
		if ( false === $encoded || strlen( $encoded ) > self::MAX_RAW_BYTES ) {
			/* translators: %s: parameter name. */
			return $this->invalid_param( sprintf( __( '%s is too large.', 'a11ykite-pdf-auditor' ), $label ) );
		}

		return true;
	}

	/**
	 * Enforces nesting depth and total nested element budget with early termination.
	 *
	 * @param array<mixed> $data    Input array.
	 * @param int          $depth   Current depth.
	 * @param int          $visited Total elements visited so far (passed by reference).
	 * @return array{depth_exceeded:bool,nodes_exceeded:bool}
	 */
	private function inspect_array_limits( array $data, $depth, &$visited ) {
		if ( $depth > self::MAX_DEPTH ) {
			return array(
				'depth_exceeded' => true,
				'nodes_exceeded' => false,
			);
		}

		foreach ( $data as $value ) {
			++$visited;
			if ( $visited > self::MAX_TOTAL_NODES ) {
				return array(
					'depth_exceeded' => false,
					'nodes_exceeded' => true,
				);
			}

			if ( is_array( $value ) ) {
				$sub = $this->inspect_array_limits( $value, $depth + 1, $visited );
				if ( $sub['depth_exceeded'] || $sub['nodes_exceeded'] ) {
					return $sub;
				}
			}
		}

		return array(
			'depth_exceeded' => false,
			'nodes_exceeded' => false,
		);
	}

	/**
	 * Sanitizes page number to >= 1.
	 *
	 * @param mixed $value Raw page param.
	 * @return int
	 */
	public function sanitize_page( $value ) {
		return max( 1, absint( $value ) );
	}

	/**
	 * Sanitizes per_page to between 1 and 100.
	 *
	 * @param mixed $value Raw per_page param.
	 * @return int
	 */
	public function sanitize_per_page( $value ) {
		$parsed = absint( $value );
		if ( $parsed < 1 ) {
			return 50;
		}
		return min( 100, $parsed );
	}

	/* ---------------------------------------------------------------------
	 * Endpoint callbacks.
	 * ------------------------------------------------------------------ */

	/**
	 * GET /items — returns paginated posts/pages, PDFs, or images.
	 *
	 * @param WP_REST_Request $request Incoming request.
	 * @return WP_REST_Response
	 */
	public function get_items( WP_REST_Request $request ) {
		$type     = sanitize_key( (string) $request->get_param( 'type' ) );
		$page     = $this->sanitize_page( $request->get_param( 'page' ) );
		$per_page = $this->sanitize_per_page( $request->get_param( 'per_page' ) );

		if ( 'media_pdf' === $type ) {
			$result = $this->query_media_pdfs( $page, $per_page );
		} elseif ( 'media_image' === $type ) {
			$result = $this->query_media_images( $page, $per_page );
		} else {
			$result = $this->query_posts_pages( $page, $per_page );
		}

		return rest_ensure_response( $result );
	}

	/**
	 * POST /audits — persists a minimized audit result for an existing page or PDF.
	 *
	 * @param WP_REST_Request $request Incoming request.
	 * @return WP_REST_Response|WP_Error
	 */
	public function save_audit( WP_REST_Request $request ) {
		$object_id   = absint( $request->get_param( 'object_id' ) );
		$object_type = sanitize_key( (string) $request->get_param( 'object_type' ) );
		$status      = sanitize_key( (string) $request->get_param( 'status' ) );

		$target = $this->validate_audit_target( $object_id, $object_type );
		if ( is_wp_error( $target ) ) {
			return $target;
		}

		$raw_summary = $request->get_param( 'summary' );
		$raw_details = $request->get_param( 'details' );

		$summary = is_array( $raw_summary ) ? $this->sanitize_audit_payload( $raw_summary ) : array();
		$details = is_array( $raw_details ) ? array_values( $this->sanitize_audit_payload( $raw_details ) ) : array();

		$json_flags   = JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES;
		$summary_json = wp_json_encode( $summary, $json_flags );
		$details_json = wp_json_encode( $details, $json_flags );

		if ( false === $summary_json || false === $details_json ) {
			return new WP_Error(
				'akpa_payload_too_large',
				__( 'The audit result could not be encoded for storage.', 'a11ykite-pdf-auditor' ),
				array( 'status' => 413 )
			);
		}

		if ( ( strlen( $summary_json ) + strlen( $details_json ) ) > self::MAX_STORED_BYTES ) {
			$omitted = 0;

			// Pass 1: trim per-issue selectors down to 3 before dropping any issue records.
			foreach ( $details as &$detail_item ) {
				if ( is_array( $detail_item ) && isset( $detail_item['selectors'] ) && is_array( $detail_item['selectors'] ) && count( $detail_item['selectors'] ) > 3 ) {
					$detail_item['selectors'] = array_slice( $detail_item['selectors'], 0, 3 );
				}
			}
			unset( $detail_item );

			$summary['details_truncated'] = true;
			$summary['details_omitted']   = 0;
			$summary_json                 = wp_json_encode( $summary, $json_flags );
			$details_json                 = wp_json_encode( $details, $json_flags );

			while (
				false !== $summary_json
				&& false !== $details_json
				&& ( strlen( $summary_json ) + strlen( $details_json ) ) > self::MAX_STORED_BYTES
				&& ! empty( $details )
			) {
				array_pop( $details );
				++$omitted;
				$summary['details_omitted'] = $omitted;
				$summary_json               = wp_json_encode( $summary, $json_flags );
				$details_json               = wp_json_encode( $details, $json_flags );
			}

			if ( false === $summary_json || false === $details_json || ( strlen( $summary_json ) + strlen( $details_json ) ) > self::MAX_STORED_BYTES ) {
				return new WP_Error(
					'akpa_payload_too_large',
					__( 'The audit result is too large to store (64 KB limit).', 'a11ykite-pdf-auditor' ),
					array( 'status' => 413 )
				);
			}
		}

		$audit = AKPA_Storage::upsert_audit( $object_id, $object_type, $status, $summary, $details );
		if ( is_wp_error( $audit ) ) {
			return $audit;
		}

		return rest_ensure_response(
			array(
				'saved' => true,
				'audit' => $audit,
			)
		);
	}

	/**
	 * Verifies the audited object exists and matches the declared type.
	 *
	 * @param int    $object_id   Post or attachment ID.
	 * @param string $object_type 'page' or 'pdf'.
	 * @return true|WP_Error
	 */
	private function validate_audit_target( $object_id, $object_type ) {
		$post = get_post( $object_id );

		if ( ! ( $post instanceof WP_Post ) ) {
			return new WP_Error(
				'akpa_object_not_found',
				__( 'The audited object does not exist.', 'a11ykite-pdf-auditor' ),
				array( 'status' => 404 )
			);
		}

		if ( 'pdf' === $object_type ) {
			if ( 'attachment' !== $post->post_type || 'application/pdf' !== get_post_mime_type( $post ) ) {
				return new WP_Error(
					'akpa_object_type_mismatch',
					__( 'The object is not a PDF attachment.', 'a11ykite-pdf-auditor' ),
					array( 'status' => 400 )
				);
			}

			return true;
		}

		$post_type_object = get_post_type_object( $post->post_type );

		if (
			'attachment' === $post->post_type
			|| in_array( $post->post_status, array( 'trash', 'auto-draft' ), true )
			|| ! ( $post_type_object instanceof WP_Post_Type )
			|| empty( $post_type_object->public )
		) {
			return new WP_Error(
				'akpa_object_type_mismatch',
				__( 'The object is not an auditable post or page.', 'a11ykite-pdf-auditor' ),
				array( 'status' => 400 )
			);
		}

		return true;
	}

	/**
	 * POST /media/alt — validates image attachment and updates alt text meta.
	 *
	 * @param WP_REST_Request $request Incoming request.
	 * @return WP_REST_Response|WP_Error
	 */
	public function update_media_alt( WP_REST_Request $request ) {
		$attachment_id = absint( $request->get_param( 'attachment_id' ) );
		$alt_text      = sanitize_text_field( (string) $request->get_param( 'alt_text' ) );

		if ( $attachment_id <= 0 || 'attachment' !== get_post_type( $attachment_id ) || ! wp_attachment_is_image( $attachment_id ) ) {
			return new WP_Error(
				'akpa_invalid_image',
				__( 'The specified attachment ID is not a valid image.', 'a11ykite-pdf-auditor' ),
				array( 'status' => 400 )
			);
		}

		if ( ! current_user_can( 'edit_post', $attachment_id ) ) {
			return new WP_Error(
				'akpa_cannot_edit_attachment',
				__( 'You are not allowed to edit this attachment.', 'a11ykite-pdf-auditor' ),
				array( 'status' => 403 )
			);
		}

		$previous = (string) get_post_meta( $attachment_id, '_wp_attachment_image_alt', true );

		if ( $request->has_param( 'expected_alt_text' ) ) {
			$expected = sanitize_text_field( (string) $request->get_param( 'expected_alt_text' ) );
			if ( $previous !== $expected && $previous !== $alt_text ) {
				return new WP_Error(
					'akpa_alt_conflict',
					__( 'This image alt text was updated by another administrator. Review the latest value and save again.', 'a11ykite-pdf-auditor' ),
					array(
						'status'           => 409,
						'current_alt_text' => $previous,
					)
				);
			}
		}

		// update_post_meta() returns false both for "unchanged value" and for real failures,
		// so compare against the persisted value afterwards instead of trusting its return value.
		if ( $previous !== $alt_text ) {
			update_post_meta( $attachment_id, '_wp_attachment_image_alt', wp_slash( $alt_text ) );
		}

		$persisted = (string) get_post_meta( $attachment_id, '_wp_attachment_image_alt', true );

		if ( $persisted !== $alt_text ) {
			return new WP_Error(
				'akpa_alt_save_failed',
				__( 'The alt text could not be saved.', 'a11ykite-pdf-auditor' ),
				array( 'status' => 500 )
			);
		}

		return rest_ensure_response(
			array(
				'saved'         => true,
				'attachment_id' => $attachment_id,
				'alt_text'      => $persisted,
			)
		);
	}

	/**
	 * GET /settings — returns opt-in frontend helper settings.
	 *
	 * @return WP_REST_Response
	 */
	public function get_settings() {
		return rest_ensure_response( AKPA_Frontend::get_settings() );
	}

	/**
	 * POST /settings — updates opt-in frontend helper settings with conflict protection.
	 *
	 * @param WP_REST_Request $request Incoming request.
	 * @return WP_REST_Response|WP_Error
	 */
	public function update_settings( WP_REST_Request $request ) {
		$current  = AKPA_Frontend::get_settings();
		$defaults = AKPA_Frontend::get_default_settings();
		$expected = $request->get_param( 'expected' );
		$updated  = array();

		foreach ( array_keys( $defaults ) as $key ) {
			if ( $request->has_param( $key ) ) {
				$new_value = rest_sanitize_boolean( $request->get_param( $key ) );

				if ( is_array( $expected ) && array_key_exists( $key, $expected ) ) {
					$expected_value = rest_sanitize_boolean( $expected[ $key ] );
					if ( $expected_value !== (bool) $current[ $key ] && $new_value !== (bool) $current[ $key ] ) {
						return new WP_Error(
							'akpa_settings_conflict',
							__( 'Settings were modified by another administrator. Latest values have been loaded; please review and save again.', 'a11ykite-pdf-auditor' ),
							array(
								'status'           => 409,
								'current_settings' => $current,
							)
						);
					}
				}

				$updated[ $key ] = $new_value;
			} else {
				$updated[ $key ] = (bool) ( $current[ $key ] ?? false );
			}
		}

		// update_option() returns false for unchanged values as well as failures,
		// so verify by reading the persisted value back.
		update_option( AKPA_Frontend::OPTION_NAME, $updated );

		$persisted = AKPA_Frontend::get_settings();

		if ( $persisted !== $updated ) {
			return new WP_Error(
				'akpa_settings_save_failed',
				__( 'The settings could not be saved.', 'a11ykite-pdf-auditor' ),
				array( 'status' => 500 )
			);
		}

		return rest_ensure_response( $persisted );
	}

	/**
	 * GET /export — returns CSV payload with formula-injection neutralization.
	 *
	 * @param WP_REST_Request $request Incoming request.
	 * @return WP_REST_Response
	 */
	public function export_csv( WP_REST_Request $request ) {
		$scope = sanitize_key( (string) $request->get_param( 'scope' ) );
		if ( ! in_array( $scope, array( 'pages', 'pdfs', 'images' ), true ) ) {
			$scope = 'pages';
		}

		$date_stamp = gmdate( 'Y-m-d' );

		if ( 'pdfs' === $scope ) {
			$filename = "a11ykite-pdfs-audit-{$date_stamp}.csv";
			$export   = $this->build_pdfs_csv();
		} elseif ( 'images' === $scope ) {
			$filename = "a11ykite-images-alt-{$date_stamp}.csv";
			$export   = $this->build_images_csv();
		} else {
			$filename = "a11ykite-pages-audit-{$date_stamp}.csv";
			$export   = $this->build_pages_csv();
		}

		return rest_ensure_response(
			array(
				'filename'       => $filename,
				'csv'            => $export['csv'],
				'exported_count' => $export['exported'],
				'total_count'    => $export['total'],
				'truncated'      => $export['total'] > $export['exported'],
			)
		);
	}

	/* ---------------------------------------------------------------------
	 * Item queries.
	 * ------------------------------------------------------------------ */

	/**
	 * Returns the shared WP_Query arguments for auditable public posts and pages.
	 *
	 * @return array<string, mixed>
	 */
	private function get_posts_base_args() {
		$public_types = get_post_types( array( 'public' => true ), 'names' );
		unset( $public_types['attachment'] );
		$post_types = ! empty( $public_types ) ? array_values( $public_types ) : array( 'post', 'page' );

		return array(
			'post_type'              => $post_types,
			'post_status'            => 'publish',
			'ignore_sticky_posts'    => true,
			'update_post_meta_cache' => false,
			'update_post_term_cache' => false,
		);
	}

	/**
	 * Queries published public posts and pages with joined last_audit records.
	 *
	 * @param int $page     Page number.
	 * @param int $per_page Items per page.
	 * @return array<string, mixed>
	 */
	private function query_posts_pages( $page, $per_page ) {
		$query = new WP_Query(
			array_merge(
				$this->get_posts_base_args(),
				array(
					'posts_per_page' => $per_page,
					'paged'          => $page,
					'orderby'        => 'modified',
					'order'          => 'DESC',
					'no_found_rows'  => false,
				)
			)
		);

		$posts    = is_array( $query->posts ) ? $query->posts : array();
		$post_ids = wp_list_pluck( $posts, 'ID' );
		$audits   = AKPA_Storage::get_audits_by_object_ids( 'page', $post_ids );

		$items = array();
		foreach ( $posts as $post ) {
			$post_id = (int) $post->ID;
			$items[] = array(
				'id'         => $post_id,
				'title'      => $this->format_plain_title( $post ),
				'post_type'  => (string) $post->post_type,
				'url'        => esc_url_raw( (string) get_permalink( $post ) ),
				'modified'   => (string) get_post_modified_time( 'c', true, $post ),
				'last_audit' => $audits[ $post_id ] ?? null,
			);
		}

		return array(
			'items'       => $items,
			'total'       => (int) $query->found_posts,
			'page'        => $page,
			'total_pages' => (int) $query->max_num_pages,
		);
	}

	/**
	 * Queries Media Library PDF attachments with joined last_audit records.
	 *
	 * @param int $page     Page number.
	 * @param int $per_page Items per page.
	 * @return array<string, mixed>
	 */
	private function query_media_pdfs( $page, $per_page ) {
		$query = new WP_Query(
			array(
				'post_type'              => 'attachment',
				'post_status'            => 'inherit',
				'post_mime_type'         => 'application/pdf',
				'posts_per_page'         => $per_page,
				'paged'                  => $page,
				'orderby'                => 'date',
				'order'                  => 'DESC',
				'no_found_rows'          => false,
				'update_post_term_cache' => false,
			)
		);

		$attachments    = is_array( $query->posts ) ? $query->posts : array();
		$attachment_ids = wp_list_pluck( $attachments, 'ID' );
		$audits         = AKPA_Storage::get_audits_by_object_ids( 'pdf', $attachment_ids );

		$items = array();
		foreach ( $attachments as $attachment ) {
			$items[] = $this->format_pdf_item( $attachment, $audits[ (int) $attachment->ID ] ?? null );
		}

		return array(
			'items'       => $items,
			'total'       => (int) $query->found_posts,
			'page'        => $page,
			'total_pages' => (int) $query->max_num_pages,
		);
	}

	/**
	 * Queries Media Library image attachments and their alt text metadata.
	 *
	 * @param int $page     Page number.
	 * @param int $per_page Items per page.
	 * @return array<string, mixed>
	 */
	private function query_media_images( $page, $per_page ) {
		$query = new WP_Query(
			array(
				'post_type'              => 'attachment',
				'post_status'            => 'inherit',
				'post_mime_type'         => 'image',
				'posts_per_page'         => $per_page,
				'paged'                  => $page,
				'orderby'                => 'date',
				'order'                  => 'DESC',
				'no_found_rows'          => false,
				'update_post_term_cache' => false,
			)
		);

		$attachments = is_array( $query->posts ) ? $query->posts : array();
		$items       = array();

		foreach ( $attachments as $attachment ) {
			$items[] = $this->format_image_item( $attachment );
		}

		return array(
			'items'       => $items,
			'total'       => (int) $query->found_posts,
			'page'        => $page,
			'total_pages' => (int) $query->max_num_pages,
		);
	}

	/**
	 * Formats a PDF attachment into the API item shape.
	 *
	 * @param WP_Post            $attachment PDF attachment.
	 * @param array|null         $audit      Last audit record.
	 * @return array<string, mixed>
	 */
	private function format_pdf_item( WP_Post $attachment, $audit ) {
		$att_id   = (int) $attachment->ID;
		$url      = (string) wp_get_attachment_url( $att_id );
		$path     = get_attached_file( $att_id );
		$filename = $this->resolve_attachment_filename( $path, $url );

		return array(
			'id'         => $att_id,
			'title'      => $this->format_plain_title( $attachment, $filename ),
			'url'        => esc_url_raw( $url ),
			'filename'   => $filename,
			'filesize'   => $this->resolve_attachment_filesize( $att_id, $path ),
			'uploaded'   => (string) get_post_time( 'c', true, $attachment ),
			'last_audit' => $audit,
		);
	}

	/**
	 * Formats an image attachment into the API item shape.
	 *
	 * @param WP_Post $attachment Image attachment.
	 * @return array<string, mixed>
	 */
	private function format_image_item( WP_Post $attachment ) {
		$att_id   = (int) $attachment->ID;
		$url      = (string) wp_get_attachment_url( $att_id );
		$path     = get_attached_file( $att_id );
		$filename = $this->resolve_attachment_filename( $path, $url );
		$alt_text = (string) get_post_meta( $att_id, '_wp_attachment_image_alt', true );
		$is_empty = ( '' === trim( $alt_text ) );

		return array(
			'id'          => $att_id,
			'title'       => $this->format_plain_title( $attachment, $filename ),
			'url'         => esc_url_raw( $url ),
			'filename'    => $filename,
			'alt_text'    => $alt_text,
			'missing_alt' => $is_empty,
			'alt_status'  => $is_empty ? 'empty' : 'present',
		);
	}

	/* ---------------------------------------------------------------------
	 * CSV export (lightweight, ID ASC batches, capped at EXPORT_LIMIT rows).
	 * ------------------------------------------------------------------ */

	/**
	 * Runs a stable ID ASC batched query and passes each batch to a handler.
	 *
	 * @param array<string, mixed> $base_args WP_Query arguments shared by every batch.
	 * @param callable             $handler   Receives an array of WP_Post objects per batch.
	 * @return array{exported:int,total:int}
	 */
	private function run_export_batches( array $base_args, callable $handler ) {
		$snapshot_query = new WP_Query(
			array_merge(
				$base_args,
				array(
					'ignore_sticky_posts' => true,
					'posts_per_page'      => self::EXPORT_LIMIT,
					'orderby'             => 'ID',
					'order'               => 'ASC',
					'fields'              => 'ids',
					'no_found_rows'       => false,
				)
			)
		);

		$total        = (int) $snapshot_query->found_posts;
		$snapshot_ids = array_values( array_unique( array_filter( array_map( 'absint', (array) $snapshot_query->posts ) ) ) );

		if ( empty( $snapshot_ids ) ) {
			return array(
				'exported' => 0,
				'total'    => $total,
			);
		}

		$seen_ids = array();

		foreach ( array_chunk( $snapshot_ids, self::EXPORT_BATCH ) as $chunk_ids ) {
			$query = new WP_Query(
				array_merge(
					$base_args,
					array(
						'ignore_sticky_posts' => true,
						'post__in'            => $chunk_ids,
						'posts_per_page'      => count( $chunk_ids ),
						'orderby'             => 'post__in',
						'no_found_rows'       => true,
					)
				)
			);

			$raw_batch    = is_array( $query->posts ) ? $query->posts : array();
			$unique_batch = array();

			foreach ( $raw_batch as $post_obj ) {
				$pid = (int) $post_obj->ID;
				if ( isset( $seen_ids[ $pid ] ) ) {
					continue;
				}
				$seen_ids[ $pid ] = true;
				$unique_batch[]   = $post_obj;
			}

			if ( ! empty( $unique_batch ) ) {
				call_user_func( $handler, $unique_batch );
			}
		}

		return array(
			'exported' => count( $seen_ids ),
			'total'    => $total,
		);
	}

	/**
	 * Builds CSV for published pages/posts and their latest audit status (no details_json read).
	 *
	 * @return array{csv:string,exported:int,total:int}
	 */
	private function build_pages_csv() {
		$rows = array(
			array( 'ID', 'Title', 'Post Type', 'URL', 'Status', 'Critical', 'Serious', 'Moderate', 'Minor', 'Total Violations', 'Needs Manual Review', 'Scan Scope', 'Scanned At' ),
		);

		$handler = function ( array $batch ) use ( &$rows ) {
			$audits = AKPA_Storage::get_audits_by_object_ids( 'page', wp_list_pluck( $batch, 'ID' ), false );

			foreach ( $batch as $post ) {
				$audit   = $audits[ (int) $post->ID ] ?? null;
				$summary = is_array( $audit ) && is_array( $audit['summary'] ?? null ) ? $audit['summary'] : array();
				$status  = $audit['status'] ?? 'not_scanned';
				$scope   = '';

				if ( 'not_scanned' !== $status ) {
					$scope = (string) $this->summary_value( $summary, array( 'scan_scope' ) );
					if ( '' === $scope ) {
						$scope = 'Automated (logged-in 1280px, child iframes excluded)';
					}
				}

				$rows[] = array(
					(int) $post->ID,
					$this->format_plain_title( $post ),
					(string) $post->post_type,
					$this->sanitize_report_url( (string) get_permalink( $post ), true ),
					$status,
					(int) ( $summary['critical'] ?? 0 ),
					(int) ( $summary['serious'] ?? 0 ),
					(int) ( $summary['moderate'] ?? 0 ),
					(int) ( $summary['minor'] ?? 0 ),
					$this->resolve_violation_count( $summary ),
					$this->summary_value( $summary, array( 'needsManualReview', 'needs_manual_review' ) ),
					$scope,
					$audit['scanned_at'] ?? '',
				);
			}
		};

		$result = $this->run_export_batches( $this->get_posts_base_args(), $handler );

		return array(
			'csv'      => $this->encode_csv_rows( $rows ),
			'exported' => $result['exported'],
			'total'    => $result['total'],
		);
	}

	/**
	 * Builds CSV for Media Library PDFs and their latest audit status (no details_json read).
	 *
	 * @return array{csv:string,exported:int,total:int}
	 */
	private function build_pdfs_csv() {
		$rows = array(
			array( 'ID', 'Title', 'Filename', 'URL', 'Filesize (Bytes)', 'Status', 'Tagged', 'Text Layer', 'Catalog Lang', 'XMP Lang', 'Pages Inspected', 'Page Count', 'Partial Scan', 'Scanned At' ),
		);

		$handler = function ( array $batch ) use ( &$rows ) {
			$audits = AKPA_Storage::get_audits_by_object_ids( 'pdf', wp_list_pluck( $batch, 'ID' ), false );

			foreach ( $batch as $attachment ) {
				$audit   = $audits[ (int) $attachment->ID ] ?? null;
				$summary = is_array( $audit ) && is_array( $audit['summary'] ?? null ) ? $audit['summary'] : array();
				$item    = $this->format_pdf_item( $attachment, null );

				$rows[] = array(
					$item['id'],
					$item['title'],
					$item['filename'],
					$this->sanitize_report_url( $item['url'], false ),
					$item['filesize'],
					$audit['status'] ?? 'not_scanned',
					$this->summary_value( $summary, array( 'tagged_status', 'tagged', 'isTagged', 'is_tagged' ) ),
					$this->summary_value( $summary, array( 'text_layer_status', 'has_text', 'hasText' ) ),
					$this->summary_value( $summary, array( 'catalog_lang_status', 'lang', 'language' ) ),
					$this->summary_value( $summary, array( 'xmp_lang_status' ) ),
					$this->summary_value( $summary, array( 'pages_inspected' ) ),
					$this->summary_value( $summary, array( 'page_count' ) ),
					$this->summary_value( $summary, array( 'partial_scan' ) ),
					$audit['scanned_at'] ?? '',
				);
			}
		};

		$result = $this->run_export_batches(
			array(
				'post_type'              => 'attachment',
				'post_status'            => 'inherit',
				'post_mime_type'         => 'application/pdf',
				'update_post_term_cache' => false,
			),
			$handler
		);

		return array(
			'csv'      => $this->encode_csv_rows( $rows ),
			'exported' => $result['exported'],
			'total'    => $result['total'],
		);
	}

	/**
	 * Builds CSV for Media Library images and their alt text state.
	 *
	 * @return array{csv:string,exported:int,total:int}
	 */
	private function build_images_csv() {
		$rows = array(
			array( 'ID', 'Title', 'Filename', 'URL', 'Alt Text', 'Alt Status' ),
		);

		$handler = function ( array $batch ) use ( &$rows ) {
			foreach ( $batch as $attachment ) {
				$item = $this->format_image_item( $attachment );

				$rows[] = array(
					$item['id'],
					$item['title'],
					$item['filename'],
					$this->sanitize_report_url( $item['url'], false ),
					$item['alt_text'],
					$item['alt_status'],
				);
			}
		};

		$result = $this->run_export_batches(
			array(
				'post_type'              => 'attachment',
				'post_status'            => 'inherit',
				'post_mime_type'         => 'image',
				'update_post_term_cache' => false,
			),
			$handler
		);

		return array(
			'csv'      => $this->encode_csv_rows( $rows ),
			'exported' => $result['exported'],
			'total'    => $result['total'],
		);
	}

	/**
	 * Reads the first present summary key and renders it as a CSV-friendly scalar.
	 *
	 * @param array<string, mixed> $summary Audit summary.
	 * @param array<int, string>   $keys    Candidate keys in priority order.
	 * @return string
	 */
	private function summary_value( array $summary, array $keys ) {
		foreach ( $keys as $key ) {
			if ( ! array_key_exists( $key, $summary ) ) {
				continue;
			}

			$value = $summary[ $key ];

			if ( is_bool( $value ) ) {
				return $value ? 'Yes' : 'No';
			}

			if ( is_scalar( $value ) ) {
				return (string) $value;
			}

			return '';
		}

		return '';
	}

	/**
	 * Resolves total violation count defensively from summary keys.
	 *
	 * @param array<string, mixed> $summary Audit summary payload.
	 * @return int
	 */
	private function resolve_violation_count( array $summary ) {
		foreach ( array( 'total', 'total_violations', 'totalViolations', 'violation_count', 'violationCount' ) as $key ) {
			if ( isset( $summary[ $key ] ) && is_numeric( $summary[ $key ] ) ) {
				return (int) $summary[ $key ];
			}
		}

		if ( isset( $summary['violations'] ) ) {
			if ( is_numeric( $summary['violations'] ) ) {
				return (int) $summary['violations'];
			}
			if ( is_array( $summary['violations'] ) ) {
				return count( $summary['violations'] );
			}
		}

		return (int) ( $summary['critical'] ?? 0 )
			+ (int) ( $summary['serious'] ?? 0 )
			+ (int) ( $summary['moderate'] ?? 0 )
			+ (int) ( $summary['minor'] ?? 0 );
	}

	/**
	 * Encodes tabular rows to RFC-4180 CSV with spreadsheet formula-injection neutralization.
	 *
	 * @param array<int, array<int, mixed>> $rows CSV rows.
	 * @return string
	 */
	private function encode_csv_rows( array $rows ) {
		$lines = array();
		foreach ( $rows as $row ) {
			$cells   = array_map( array( $this, 'escape_csv_cell' ), $row );
			$lines[] = implode( ',', $cells );
		}
		return implode( "\n", $lines );
	}

	/**
	 * Escapes a single CSV cell and neutralizes leading formula triggers.
	 *
	 * Covers ASCII/control/space prefixes before = + - @ and the full-width / look-alike
	 * variants (＝ ＋ － ＠ ー −) that spreadsheet software may interpret as formulas.
	 *
	 * @param mixed $value Cell value.
	 * @return string
	 */
	private function escape_csv_cell( $value ) {
		$str = str_replace( array( "\r\n", "\r", "\n" ), ' ', (string) $value );
		$str = wp_check_invalid_utf8( $str, true );

		if ( '' !== $str && 0 !== preg_match( '/^[\x00-\x20\x{00A0}\x{3000}]*[=+\-@\x{FF1D}\x{FF0B}\x{FF0D}\x{FF20}\x{30FC}\x{2212}]/u', $str ) ) {
			$str = "'" . $str;
		}

		return '"' . str_replace( '"', '""', $str ) . '"';
	}

	/* ---------------------------------------------------------------------
	 * Shared helpers.
	 * ------------------------------------------------------------------ */

	/**
	 * Resolves plain-text post/attachment title without HTML entity artifacts.
	 *
	 * @param WP_Post $post     Post object.
	 * @param string  $fallback Fallback title if empty.
	 * @return string
	 */
	private function format_plain_title( WP_Post $post, $fallback = '' ) {
		$raw     = get_the_title( $post );
		$decoded = html_entity_decode( (string) $raw, ENT_QUOTES | ENT_HTML5, 'UTF-8' );
		$clean   = trim( wp_strip_all_tags( $decoded ) );

		if ( '' !== $clean ) {
			return $clean;
		}

		if ( '' !== $fallback ) {
			return $fallback;
		}

		return __( '(No title)', 'a11ykite-pdf-auditor' );
	}

	/**
	 * Extracts the basename of an attachment file path or URL.
	 *
	 * @param string|false $path Attached file path.
	 * @param string       $url  Attachment URL.
	 * @return string
	 */
	private function resolve_attachment_filename( $path, $url ) {
		if ( is_string( $path ) && '' !== $path ) {
			return wp_basename( $path );
		}
		if ( '' !== $url ) {
			$url_path = (string) wp_parse_url( $url, PHP_URL_PATH );
			return '' !== $url_path ? wp_basename( $url_path ) : '';
		}
		return '';
	}

	/**
	 * Resolves attachment filesize in bytes from metadata or disk.
	 *
	 * @param int          $attachment_id Attachment ID.
	 * @param string|false $path          Attached file path.
	 * @return int
	 */
	private function resolve_attachment_filesize( $attachment_id, $path ) {
		$meta = wp_get_attachment_metadata( $attachment_id );
		if ( is_array( $meta ) && isset( $meta['filesize'] ) ) {
			return absint( $meta['filesize'] );
		}
		if ( is_string( $path ) && '' !== $path && file_exists( $path ) ) {
			$size = filesize( $path );
			return false !== $size ? (int) $size : 0;
		}
		return 0;
	}

	/**
	 * Strips query string and fragment from a URL value so session tokens are never stored.
	 *
	 * @param string $url URL string.
	 * @return string
	 */
	private function strip_url_query( $url ) {
		$url = (string) $url;

		foreach ( array( '?', '#' ) as $delimiter ) {
			$position = strpos( $url, $delimiter );
			if ( false !== $position ) {
				$url = substr( $url, 0, $position );
			}
		}

		return esc_url_raw( $url );
	}

	/**
	 * Strips signed/expiring URL parameters and fragments for shareable CSV exports.
	 *
	 * @param string $url                  Raw URL.
	 * @param bool   $allow_wp_identifiers Keep only public WordPress ID params (p, page_id, post_type, attachment_id).
	 * @return string
	 */
	private function sanitize_report_url( $url, $allow_wp_identifiers = false ) {
		$url = trim( (string) $url );
		if ( '' === $url ) {
			return '';
		}

		$parts = wp_parse_url( $url );
		if ( ! is_array( $parts ) || empty( $parts['scheme'] ) || empty( $parts['host'] ) ) {
			return $this->strip_url_query( $url );
		}

		$scheme = strtolower( (string) $parts['scheme'] );
		if ( ! in_array( $scheme, array( 'http', 'https' ), true ) ) {
			return '';
		}

		$rebuilt = $scheme . '://' . $parts['host'];
		if ( isset( $parts['port'] ) ) {
			$rebuilt .= ':' . (int) $parts['port'];
		}
		$rebuilt .= isset( $parts['path'] ) ? (string) $parts['path'] : '';

		if ( $allow_wp_identifiers && ! empty( $parts['query'] ) ) {
			parse_str( (string) $parts['query'], $query_params );
			$safe_query = array();
			foreach ( array( 'p', 'page_id', 'post_type', 'attachment_id' ) as $allowed_key ) {
				if ( isset( $query_params[ $allowed_key ] ) && is_scalar( $query_params[ $allowed_key ] ) ) {
					$val = sanitize_key( (string) $query_params[ $allowed_key ] );
					if ( '' !== $val ) {
						$safe_query[ $allowed_key ] = $val;
					}
				}
			}
			if ( ! empty( $safe_query ) ) {
				$rebuilt .= '?' . http_build_query( $safe_query, '', '&', PHP_QUERY_RFC3986 );
			}
		}

		return esc_url_raw( $rebuilt );
	}

	/**
	 * Redacts attribute selector values and embedded query strings from CSS selectors.
	 *
	 * @param string $selector CSS selector string.
	 * @return string
	 */
	private function sanitize_selector_string( $selector ) {
		$clean = (string) preg_replace(
			'/\[\s*(href|src|srcset|action|formaction|poster|value|content|data-[a-z0-9_-]+)\s*(?:[~|^$*]?=\s*(?:"[^"]*"|\'[^\']*\'|[^\]]+))\s*\]/i',
			'[$1]',
			(string) $selector
		);

		$clean = (string) preg_replace_callback(
			'/https?:\/\/[^\s"\'\]\)]+/i',
			array( $this, 'strip_embedded_selector_url' ),
			$clean
		);

		return $clean;
	}

	/**
	 * Callback removing query string and fragment from a URL matched inside a selector.
	 *
	 * @param array<int, string> $matches Regex match array.
	 * @return string
	 */
	private function strip_embedded_selector_url( array $matches ) {
		return $this->strip_url_query( $matches[0] );
	}

	/**
	 * Recursively sanitizes and minimizes an audit summary/details payload.
	 *
	 * Raw DOM HTML fragments, failure summaries, and other logged-in page content are dropped.
	 * URL-like values lose their query string/fragment while preserving percent-encoding.
	 * Selector/node lists are redacted and capped.
	 *
	 * @param array<mixed> $data          Input array.
	 * @param int          $current_depth Recursion guard depth.
	 * @param bool         $in_selectors  Whether recursion is inside selectors/target.
	 * @return array<mixed>
	 */
	private function sanitize_audit_payload( array $data, $current_depth = 0, $in_selectors = false ) {
		if ( $current_depth > self::MAX_DEPTH ) {
			return array();
		}

		$clean = array();

		foreach ( $data as $key => $value ) {
			if ( is_int( $key ) ) {
				$safe_key = $key;
			} else {
				$safe_key = mb_substr( sanitize_text_field( (string) $key ), 0, 100, 'UTF-8' );

				if ( '' === $safe_key || in_array( strtolower( $safe_key ), self::BLOCKED_DETAIL_KEYS, true ) ) {
					continue;
				}
			}

			if ( is_array( $value ) ) {
				$lower_key      = is_string( $safe_key ) ? strtolower( $safe_key ) : '';
				$child_selector = $in_selectors || in_array( $lower_key, array( 'selectors', 'target' ), true );

				if ( in_array( $lower_key, array( 'selectors', 'target', 'nodes' ), true ) && array_keys( $value ) === range( 0, count( $value ) - 1 ) ) {
					$value = array_slice( $value, 0, self::MAX_LIST_ITEMS );
				}

				$clean[ $safe_key ] = $this->sanitize_audit_payload( $value, $current_depth + 1, $child_selector );
			} elseif ( is_bool( $value ) || is_int( $value ) || is_float( $value ) || null === $value ) {
				$clean[ $safe_key ] = $value;
			} elseif ( is_string( $value ) ) {
				$text = wp_check_invalid_utf8( $value, true );

				if ( is_string( $safe_key ) && 1 === preg_match( '/url$/i', $safe_key ) ) {
					$clean_url          = $this->strip_url_query( $text );
					$clean[ $safe_key ] = mb_substr( $clean_url, 0, self::MAX_STRING_LENGTH, 'UTF-8' );
					continue;
				}

				if ( $in_selectors ) {
					$text = $this->sanitize_selector_string( $text );
				}

				$clean[ $safe_key ] = mb_substr( sanitize_text_field( $text ), 0, self::MAX_STRING_LENGTH, 'UTF-8' );
			}
		}

		return $clean;
	}
}
