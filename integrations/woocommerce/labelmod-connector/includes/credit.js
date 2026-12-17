/* global window */
(() => {
    const data = window.wc.wcSettings.getSetting('lmc_credit_data', {});
    const balance = Number(data.balance);
    if (!data.title || !Number.isSafeInteger(balance) || balance <= 0) return;
    const message = window.wp.element.createElement('p', { dir: 'rtl' },
        'اعتبار شما ' + (balance / 10).toLocaleString('fa-IR') + ' تومان است. ' +
        (data.partial ? 'تا سقف مبلغ سفارش از اعتبار پرداخت می‌شود و در صورت نیاز برای باقی‌مانده به درگاه می‌روید.' :
            'همهٔ مبلغ سفارش از اعتبار پرداخت می‌شود.'));
    window.wc.wcBlocksRegistry.registerPaymentMethod({
        name: 'lmc_credit',
        label: data.title,
        ariaLabel: data.title,
        content: message,
        edit: message,
        canMakePayment: ({ cartTotals }) => {
            const total = Number(cartTotals?.total_price) / (10 ** Number(cartTotals?.currency_minor_unit)) * data.unit;
            return Number.isSafeInteger(total) && total > 0 && total % data.unit === 0 &&
                (total <= balance || data.partial === true);
        },
        supports: { features: ['products'] },
    });
})();
