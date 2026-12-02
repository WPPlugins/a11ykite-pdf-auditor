<?php
/**
 * Uninstall handler for A11yKite — Media & PDF Accessibility Auditor.
 *
 * Removes only data created by this plugin: the {prefix}akpa_audits table and plugin options.
 * Media Library alt text (_wp_attachment_image_alt) is user content and is never removed.
 *
 * @package A11yKite_PDF_Auditor
 */

if ( ! defined( 'ABSPATH' ) || ! defined( 'WP_UNINSTALL_PLUGIN' ) ) {
	exit;
}

/**
 * Removes A11yKite table, options, and transients for the current site context.
 *
 * @return void
 */
function akpa_uninstall_current_site() {
	global $wpdb;

	$table_name = $wpdb->prefix . 'akpa_audits';

	// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching, WordPress.DB.DirectDatabaseQuery.SchemaChange
	$wpdb->query( $wpdb->prepare( 'DROP TABLE IF EXISTS %i', $table_name ) );

	delete_option( 'akpa_frontend_settings' );
	delete_option( 'akpa_db_version' );
	delete_transient( 'akpa_db_retry_lock' );
}

if ( is_multisite() ) {
	$akpa_batch_size = 100;
	$akpa_offset     = 0;

	do {
		$akpa_site_ids = get_sites(
			array(
				'fields'  => 'ids',
				'number'  => $akpa_batch_size,
				'offset'  => $akpa_offset,
				'orderby' => 'id',
				'order'   => 'ASC',
			)
		);

		if ( ! is_array( $akpa_site_ids ) ) {
			break;
		}

		foreach ( $akpa_site_ids as $akpa_site_id ) {
			switch_to_blog( (int) $akpa_site_id );
			akpa_uninstall_current_site();
			restore_current_blog();
		}

		$akpa_offset += $akpa_batch_size;
	} while ( count( $akpa_site_ids ) === $akpa_batch_size );
} else {
	akpa_uninstall_current_site();
}
