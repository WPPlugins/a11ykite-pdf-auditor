<?php
/**
 * Database storage handler for A11yKite audit records.
 *
 * @package A11yKite_PDF_Auditor
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Manages the {prefix}akpa_audits table and audit persistence.
 */
class AKPA_Storage {

	/**
	 * Allowed object types for audit records.
	 *
	 * @var array<int, string>
	 */
	const ALLOWED_OBJECT_TYPES = array( 'page', 'pdf' );

	/**
	 * Allowed audit status values.
	 *
	 * @var array<int, string>
	 */
	const ALLOWED_STATUSES = array( 'pass', 'warning', 'fail', 'error' );

	/**
	 * Returns the prefixed audits table name.
	 *
	 * @return string
	 */
	public static function get_table_name() {
		global $wpdb;
		return $wpdb->prefix . 'akpa_audits';
	}

	/**
	 * Runs activation setup: creates database table and seeds default options.
	 *
	 * The stored schema version is only updated when the table was verified to exist.
	 *
	 * @return void
	 */
	public static function activate() {
		if ( self::create_table() ) {
			update_option( 'akpa_db_version', AKPA_VERSION );
			delete_transient( 'akpa_db_retry_lock' );
		}

		if ( false === get_option( 'akpa_frontend_settings', false ) ) {
			add_option(
				'akpa_frontend_settings',
				array(
					'skip_link'       => false,
					'focus_outline'   => false,
					'new_tab_warning' => false,
				)
			);
		}
	}

	/**
	 * Ensures the database schema exists when plugin is loaded or upgraded.
	 *
	 * On failure the version option is left untouched so the problem stays visible via an
	 * admin notice and the setup is retried on the next admin request.
	 *
	 * @return void
	 */
	public static function maybe_upgrade() {
		if ( self::is_schema_ready() ) {
			return;
		}

		// Throttle repeated retries on public requests; always retry inside wp-admin.
		if ( ! is_admin() && get_transient( 'akpa_db_retry_lock' ) ) {
			return;
		}

		if ( self::create_table() ) {
			update_option( 'akpa_db_version', AKPA_VERSION );
			delete_transient( 'akpa_db_retry_lock' );
		} else {
			set_transient( 'akpa_db_retry_lock', 1, 5 * MINUTE_IN_SECONDS );
		}
	}

	/**
	 * Whether the stored schema version matches the running plugin version.
	 *
	 * @return bool
	 */
	public static function is_schema_ready() {
		return AKPA_VERSION === (string) get_option( 'akpa_db_version', '' );
	}

	/**
	 * Checks whether the audits table exists in the current database.
	 *
	 * @return bool
	 */
	public static function table_exists() {
		global $wpdb;

		$table_name = self::get_table_name();

		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching
		$found = $wpdb->get_var(
			$wpdb->prepare(
				'SHOW TABLES LIKE %s',
				$wpdb->esc_like( $table_name )
			)
		);

		return is_string( $found ) && strtolower( $found ) === strtolower( $table_name );
	}

	/**
	 * Creates or updates the {prefix}akpa_audits table via dbDelta and verifies it exists.
	 *
	 * @return bool True when the table exists after dbDelta.
	 */
	public static function create_table() {
		global $wpdb;

		$table_name      = self::get_table_name();
		$charset_collate = $wpdb->get_charset_collate();

		require_once ABSPATH . 'wp-admin/includes/upgrade.php';

		$sql = "CREATE TABLE {$table_name} (
			id bigint(20) unsigned NOT NULL AUTO_INCREMENT,
			object_id bigint(20) unsigned NOT NULL,
			object_type varchar(20) NOT NULL,
			status varchar(20) NOT NULL DEFAULT 'pass',
			summary_json longtext NOT NULL,
			details_json longtext NOT NULL,
			scanned_at datetime NOT NULL,
			PRIMARY KEY  (id),
			UNIQUE KEY object_lookup (object_type,object_id),
			KEY status_idx (status)
		) {$charset_collate};";

		dbDelta( $sql );

		return self::table_exists();
	}

	/**
	 * Upserts a page or PDF audit record into {prefix}akpa_audits.
	 *
	 * @param int    $object_id   WordPress post or attachment ID.
	 * @param string $object_type 'page' or 'pdf'.
	 * @param string $status      'pass', 'warning', 'fail', or 'error'.
	 * @param array  $summary     Summary metrics array.
	 * @param array  $details     Detailed issues array.
	 * @return array|WP_Error Normalized audit array or WP_Error on failure.
	 */
	public static function upsert_audit( $object_id, $object_type, $status, $summary, $details ) {
		global $wpdb;

		$object_id   = absint( $object_id );
		$object_type = sanitize_key( (string) $object_type );
		$status      = sanitize_key( (string) $status );

		if ( $object_id <= 0 ) {
			return new WP_Error(
				'akpa_invalid_object_id',
				__( 'A valid positive object_id is required.', 'a11ykite-pdf-auditor' ),
				array( 'status' => 400 )
			);
		}

		if ( ! in_array( $object_type, self::ALLOWED_OBJECT_TYPES, true ) ) {
			return new WP_Error(
				'akpa_invalid_object_type',
				__( 'object_type must be page or pdf.', 'a11ykite-pdf-auditor' ),
				array( 'status' => 400 )
			);
		}

		if ( ! in_array( $status, self::ALLOWED_STATUSES, true ) ) {
			return new WP_Error(
				'akpa_invalid_status',
				__( 'status must be pass, warning, fail, or error.', 'a11ykite-pdf-auditor' ),
				array( 'status' => 400 )
			);
		}

		$table_name   = self::get_table_name();
		$summary_json = wp_json_encode( $summary, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES );
		$details_json = wp_json_encode( $details, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES );
		$scanned_at   = gmdate( 'Y-m-d H:i:s' );

		if ( false === $summary_json ) {
			$summary_json = '{}';
		}

		if ( false === $details_json ) {
			$details_json = '[]';
		}

		// Check whether a record already exists (portable across MySQL and WP Playground SQLite).
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching
		$existing_id = $wpdb->get_var(
			$wpdb->prepare(
				'SELECT id FROM %i WHERE object_type = %s AND object_id = %d',
				$table_name,
				$object_type,
				$object_id
			)
		);

		$row_data = array(
			'object_id'    => $object_id,
			'object_type'  => $object_type,
			'status'       => $status,
			'summary_json' => $summary_json,
			'details_json' => $details_json,
			'scanned_at'   => $scanned_at,
		);

		$row_formats = array( '%d', '%s', '%s', '%s', '%s', '%s' );

		$record_id = 0;

		if ( ! empty( $existing_id ) ) {
			$record_id = (int) $existing_id;
			$updated   = self::update_row( $table_name, $row_data, $row_formats, $record_id );

			if ( false === $updated ) {
				return new WP_Error(
					'akpa_db_update_failed',
					__( 'Failed to update the audit record.', 'a11ykite-pdf-auditor' ),
					array( 'status' => 500 )
				);
			}
		} else {
			// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching
			$inserted = $wpdb->insert( $table_name, $row_data, $row_formats );

			if ( false === $inserted ) {
				// A concurrent request may have inserted the same unique key; look it up and update.
				// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching
				$retry_id = $wpdb->get_var(
					$wpdb->prepare(
						'SELECT id FROM %i WHERE object_type = %s AND object_id = %d',
						$table_name,
						$object_type,
						$object_id
					)
				);

				if ( empty( $retry_id ) ) {
					return new WP_Error(
						'akpa_db_insert_failed',
						__( 'Failed to save the audit record.', 'a11ykite-pdf-auditor' ),
						array( 'status' => 500 )
					);
				}

				$record_id = (int) $retry_id;
				$updated   = self::update_row( $table_name, $row_data, $row_formats, $record_id );

				if ( false === $updated ) {
					return new WP_Error(
						'akpa_db_update_failed',
						__( 'Failed to update the audit record.', 'a11ykite-pdf-auditor' ),
						array( 'status' => 500 )
					);
				}
			} else {
				$record_id = (int) $wpdb->insert_id;
			}
		}

		return array(
			'id'          => $record_id,
			'object_id'   => $object_id,
			'object_type' => $object_type,
			'status'      => $status,
			'summary'     => $summary,
			'details'     => $details,
			'scanned_at'  => $scanned_at,
		);
	}

	/**
	 * Updates a single audit row by primary key.
	 *
	 * @param string               $table_name Table name.
	 * @param array<string, mixed> $row_data   Column values.
	 * @param array<int, string>   $formats    Column formats.
	 * @param int                  $record_id  Primary key.
	 * @return int|false Rows affected or false on database error.
	 */
	private static function update_row( $table_name, array $row_data, array $formats, $record_id ) {
		global $wpdb;

		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching
		return $wpdb->update(
			$table_name,
			$row_data,
			array( 'id' => (int) $record_id ),
			$formats,
			array( '%d' )
		);
	}

	/**
	 * Fetches audit records keyed by object_id for a given object_type and list of IDs.
	 *
	 * @param string          $object_type     'page' or 'pdf'.
	 * @param array<int, int> $object_ids      List of post or attachment IDs.
	 * @param bool            $include_details Whether to read the (potentially large) details_json column.
	 * @return array<int, array> Map of object_id => normalized audit array.
	 */
	public static function get_audits_by_object_ids( $object_type, array $object_ids, $include_details = true ) {
		global $wpdb;

		$object_type = sanitize_key( (string) $object_type );
		if ( ! in_array( $object_type, self::ALLOWED_OBJECT_TYPES, true ) ) {
			return array();
		}

		$clean_ids = array_values( array_unique( array_filter( array_map( 'absint', $object_ids ) ) ) );
		if ( empty( $clean_ids ) ) {
			return array();
		}

		$table_name = self::get_table_name();
		$query_args = array_merge( array( $table_name, $object_type ), $clean_ids );

		if ( $include_details ) {
			// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching
			$rows = $wpdb->get_results(
				$wpdb->prepare(
					'SELECT id, object_id, object_type, status, summary_json, details_json, scanned_at FROM %i WHERE object_type = %s AND object_id IN (' . implode( ', ', array_fill( 0, count( $clean_ids ), '%d' ) ) . ')',
					$query_args
				),
				ARRAY_A
			);
		} else {
			// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching
			$rows = $wpdb->get_results(
				$wpdb->prepare(
					'SELECT id, object_id, object_type, status, summary_json, scanned_at FROM %i WHERE object_type = %s AND object_id IN (' . implode( ', ', array_fill( 0, count( $clean_ids ), '%d' ) ) . ')',
					$query_args
				),
				ARRAY_A
			);
		}

		if ( ! is_array( $rows ) ) {
			return array();
		}

		$map = array();
		foreach ( $rows as $row ) {
			$formatted                      = self::format_row( $row );
			$map[ $formatted['object_id'] ] = $formatted;
		}

		return $map;
	}

	/**
	 * Normalizes a raw database row into the API audit shape.
	 *
	 * @param array<string, mixed> $row Database row.
	 * @return array<string, mixed>
	 */
	private static function format_row( array $row ) {
		$summary = json_decode( (string) ( $row['summary_json'] ?? '{}' ), true );
		$details = json_decode( (string) ( $row['details_json'] ?? '[]' ), true );

		return array(
			'id'          => (int) ( $row['id'] ?? 0 ),
			'object_id'   => (int) ( $row['object_id'] ?? 0 ),
			'object_type' => (string) ( $row['object_type'] ?? '' ),
			'status'      => (string) ( $row['status'] ?? 'pass' ),
			'summary'     => is_array( $summary ) ? $summary : array(),
			'details'     => is_array( $details ) ? $details : array(),
			'scanned_at'  => (string) ( $row['scanned_at'] ?? '' ),
		);
	}
}
