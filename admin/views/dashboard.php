<?php
/**
 * Admin dashboard shell template for A11yKite — Media & PDF Accessibility Auditor.
 *
 * @package A11yKite_PDF_Auditor
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}
?>
<div class="wrap akpa-wrap" id="akpa-root">
	<h1><?php echo esc_html__( 'A11yKite — Media & PDF Accessibility Auditor', 'a11ykite-pdf-auditor' ); ?></h1>

	<div class="akpa-disclaimer" role="note">
		<p>
			<strong><?php esc_html_e( 'Audit Scope Notice:', 'a11ykite-pdf-auditor' ); ?></strong>
			<?php esc_html_e( 'Automated page checks run inside your logged-in desktop view (1280px wide, excluding embedded child iframes) on trusted pages of your own site, cannot detect all WCAG 2.2 criteria, and do not constitute legal certification of ADA or EAA compliance. Media PDF checks verify document structure tags, selectable text, and language/title metadata rather than image alt text inside PDFs.', 'a11ykite-pdf-auditor' ); ?>
		</p>
	</div>

	<div id="akpa-app" data-akpa-config="<?php echo esc_attr( isset( $akpa_config_json ) && is_string( $akpa_config_json ) ? $akpa_config_json : '{}' ); ?>">
		<p class="akpa-loading"><?php esc_html_e( 'Loading A11yKite Auditor...', 'a11ykite-pdf-auditor' ); ?></p>
	</div>

	<noscript>
		<div class="notice notice-error">
			<p><?php esc_html_e( 'JavaScript is required to run A11yKite client-side WCAG 2.2 and PDF accessibility audits in your browser.', 'a11ykite-pdf-auditor' ); ?></p>
		</div>
	</noscript>
</div>
