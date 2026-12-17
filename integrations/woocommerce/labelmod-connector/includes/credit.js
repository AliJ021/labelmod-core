/* global window */
(() => {
    const data = window.wc.wcSettings.getSetting('lmc_credit_data', {});
    if (!data.title) return;
    const message = window.wp.element.createElement('p', { dir: 'rtl' }, data.description);
    window.wc.wcBlocksRegistry.registerPaymentMethod({
        name: 'lmc_credit',
        label: data.title,
        ariaLabel: data.title,
        content: message,
        edit: message,
        canMakePayment: () => true,
        supports: { features: ['products'] },
    });
})();
