import {
    log, getConfiguration, getNsDataThroughFile, formatMoney, getErrorInfo, tail
} from './helpers.js';

const argsSchema = [
    ['enable-logging', false], // Pop up a tail window and log progress
    ['on-completion-script', null], // Optional script to run when done
    ['on-completion-script-args', []], // Optional args to pass to the completion script
    ['kill-all-scripts', false], // Legacy flag from blackjack casino.js (no longer needed, ignored)
];

export function autocomplete(data, args) {
    data.flags(argsSchema);
    const lastFlag = args.length > 1 ? args[args.length - 2] : null;
    if (["--on-completion-script"].includes(lastFlag))
        return data.scripts;
    return [];
}

/** Deterministic coin-flip casino solver (ported from SphyxOS/cheats/casino.js).
 * Learns the 1024-step PRNG cycle at $0 wager, then replays at $10k/flip until the $10b cap without saving/reloading.
 * @param {NS} ns */
export async function main(ns) {
    const options = getConfiguration(ns, argsSchema);
    if (!options) return;
    const verbose = options['enable-logging'];
    if (verbose) tail(ns);
    else ns.disableLog('ALL');

    const doc = globalThis['document'];
    const find = (xpath) => doc.evaluate(xpath, doc, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
    const getReactProps = (elem) => {
        const key = Object.getOwnPropertyNames(elem).find(p => p.includes('__reactProps'));
        return key ? elem[key] : elem[Object.keys(elem)[1]];
    };
    const click = (elem) => {
        const props = getReactProps(elem);
        if (!props?.onClick) throw new Error('Could not find React onClick handler on element.');
        props.onClick({ isTrusted: true });
    };
    const setWager = (input, value) => {
        input.value = value;
        const props = getReactProps(input);
        if (props?.onChange) props.onChange({ isTrusted: true, target: { value: String(value) } });
    };
    const findWithRetry = async (xpath, retries = 15, delayMs = 20) => {
        for (let i = 0; i < retries; i++) {
            const el = find(xpath);
            if (el) return el;
            await ns.sleep(delayMs);
        }
        return null;
    };

    const getCasinoEarnings = async () =>
        (await getNsDataThroughFile(ns, 'ns.getMoneySources()'))?.sinceInstall?.casino ?? 0;

    if (await getCasinoEarnings() >= 1e10) {
        log(ns, 'INFO: Already earned $10b from the casino. Skipping...', true);
        return await launchCompletion(ns, options);
    }

    // Background any focus work (training/studying/faction work) so it doesn't hide the casino UI
    const btnUnfocus = await findWithRetry("//button[text()='Do something else simultaneously']", 3, 20);
    if (btnUnfocus) {
        click(btnUnfocus);
        await ns.sleep(50);
    }

    // Travel to Aevum if needed (prefer SF4, fall back to UI click)
    let player = ns.getPlayer();
    if (player.city !== 'Aevum') {
        if (player.money < 2e5)
            return log(ns, 'ERROR: Need at least $200k to travel to Aevum for the casino.', true, 'error');
        let travelled = false;
        try {
            travelled = await getNsDataThroughFile(ns, 'ns.singularity.travelToCity(ns.args[0])', null, ['Aevum']);
        } catch { /* no SF4 */ }
        if (!travelled) {
            const navTravel = await findWithRetry("//div[@role='button' and ./div/p/text()='Travel']");
            if (navTravel) click(navTravel);
            const btnAevum = await findWithRetry("//span[contains(@class,'travel') and ./text()='A']");
            if (btnAevum) click(btnAevum);
            await ns.sleep(50);
            if (ns.getPlayer().city !== 'Aevum') {
                const btnConfirm = await findWithRetry("//button[p/text()='Travel']", 5, 20);
                if (btnConfirm) click(btnConfirm);
            }
            await ns.sleep(50);
        }
        if (ns.getPlayer().city !== 'Aevum')
            return log(ns, `ERROR: Failed to travel to Aevum (still in ${ns.getPlayer().city}).`, true, 'error');
    }

    // Navigate to Iker Molina Casino (prefer SF4, fall back to City UI)
    let atCasino = false;
    try {
        atCasino = await getNsDataThroughFile(ns, 'ns.singularity.goToLocation(ns.args[0])', null, ['Iker Molina Casino']);
    } catch { /* no SF4 */ }
    if (!atCasino) {
        const navCity = await findWithRetry("//div[(@role = 'button') and (contains(., 'City'))]");
        if (navCity) click(navCity);
        const btnCasino = await findWithRetry("//span[@aria-label = 'Iker Molina Casino']");
        if (btnCasino) click(btnCasino);
    }

    // Enter coin flip
    const coinflip = await findWithRetry("//button[contains(text(), 'coin flip')]");
    if (!coinflip)
        return log(ns, 'ERROR: Could not find the "coin flip" button at the casino.', true, 'error');
    click(coinflip);

    const tails = await findWithRetry("//button[contains(text(), 'Tail!')]");
    const heads = await findWithRetry("//button[contains(text(), 'Head!')]");
    const input = await findWithRetry("//input[@type='number']");
    if (!tails || !heads || !input)
        return log(ns, 'ERROR: Could not locate coin flip controls (Tail!/Head!/wager input).', true, 'error');

    // Step 1: Record the 1024-step PRNG cycle with $0 bets
    log(ns, 'INFO: Learning 1024-step coin flip sequence...', true);
    const sequence = [];
    setWager(input, 0);
    await ns.sleep(0);

    for (let i = 0; i < 1024; i++) {
        click(tails);
        // Bitburner v2.3+ (versionNumber >= 44) renders <span>Tail</span>/<span>Head</span>; older versions used <p>T</p>/<p>H</p>
        const isTails = find("//span[text() = 'Tail']") || find("//p[text() = 'T']");
        const isHeads = find("//span[text() = 'Head']") || find("//p[text() = 'H']");
        if (isTails) sequence.push('T');
        else if (isHeads) sequence.push('H');
        else {
            if (find("//span[contains(text(), 'Alright cheater get out of here')]")) {
                log(ns, 'INFO: Already kicked out of the casino.', true);
                return await launchCompletion(ns, options);
            }
            return log(ns, `ERROR: Lost coin flip UI while learning sequence at step ${i}. Aborting.`, true, 'error');
        }
        if (i % 64 === 0) await ns.sleep(0);
    }

    // Step 2: Set $10,000 max coin-flip wager and navigate back to Terminal (the captured button refs keep working off-screen)
    setWager(input, 10000);
    await ns.sleep(0);
    try {
        const terminalNav = find("//div[(@role = 'button') and (contains(., 'Terminal'))]");
        if (terminalNav) click(terminalNav);
    } catch { /* non-fatal */ }
    await ns.sleep(0);

    // Step 3: Replay the sequence until kicked out at $10b (1,000,000 wins at $10k each)
    log(ns, 'INFO: Sequence learned. Winning $10b from coin flip (you can use the UI freely)...', true);
    let loops = 0;
    try {
        while (true) {
            click(sequence[loops % 1024] === 'T' ? tails : heads);
            loops++;
            if (loops % 2000 === 0) {
                await ns.sleep(4);
                // Check earnings periodically via RAM-dodged helper (every 100k flips = ~$1b)
                if (loops % 100000 === 0 && await getCasinoEarnings() >= 1e10) break;
                if (find("//span[contains(text(), 'Alright cheater get out of here')]")) {
                    const closeModal = find("//button[contains(@class,'closeButton')]");
                    if (closeModal) click(closeModal);
                    break;
                }
            }
        }
    } catch (err) {
        return log(ns, `ERROR: casino.js failed during coin flip replay: ${getErrorInfo(err)}`, true, 'error');
    }

    const earned = await getCasinoEarnings();
    log(ns, `SUCCESS: Finished casino coin flip (${formatMoney(earned)} earned).`, true, 'success');
    await launchCompletion(ns, options);
}

/** @param {NS} ns */
async function launchCompletion(ns, options) {
    const completionScript = options['on-completion-script'];
    if (!completionScript) return;
    const completionArgs = options['on-completion-script-args'] ?? [];
    if (ns.run(completionScript, 1, ...completionArgs))
        log(ns, `INFO: casino.js shutting down and launching ${completionScript}...`, false, 'info');
    else
        log(ns, `WARNING: casino.js shutting down, but failed to launch ${completionScript}...`, false, 'warning');
}
