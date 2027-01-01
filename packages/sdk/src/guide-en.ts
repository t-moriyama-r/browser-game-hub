import type { ProductView } from '@game-api/contracts';
import {
  isLocal,
  itemsWithData,
  oddsUrl,
  oneLine,
  scriptTag,
  type GuideInput,
} from './guide-parts.ts';
import { SDK_GLOBAL as HUB, SERVICE_NAME_EN as NAME } from './service.ts';

/** AI に貼って渡す説明の英語。日本語(guide.ts)を直したら、こちらも同じように直す。章と決まりの数が合わないと、テストが落ちる。 */
export function integrationGuideEn(input: GuideInput): string {
  const { game, products } = input;
  return `# Add purchases to the game

Add buttons to this game, "${oneLine(game.name)}", that let players buy the products listed under "Products" below.
The person asking you does not know how to program. Write all of the code yourself, and report back without technical terms.

Payment, showing prices and chances, the draws and the purchase records are all handled by an outside service called "${NAME}". You need no server and no secret key.
Change only the parts that have to do with purchases.

## 1. Load it

Put this one line in the HTML exactly as it is, before the game's own scripts. The URL and the ID are the ones for this game. ${stage(input.serviceOrigin)} It gives you a global variable called \`${HUB}\`. If the game already has a variable or function with this name, the game stops. Check first, and rename the one in the game if there is one.

\`\`\`html
${scriptTag(input)}
\`\`\`

## 2. Products

Use the IDs without changing a single character.
If the game does not have the content of a product yet, make a small placeholder that fits its name, and say so in part 2 of your report.

${products.map(describeProduct).join('\n')}

## 3. Call it

You will use these four functions. Each of them returns a Promise.

- \`${HUB}.buy(ID)\`: buys a product that is bought once. Returns \`true\` when the player can use it, or \`false\` if they stopped. If they already own it, it returns \`true\` without asking them to pay. After \`true\`, you may unlock it on the spot without loading the items again.
- \`${HUB}.gacha(ID)\`: draws from a gacha. Returns \`[{ id, name }]\` in the order drawn, or an empty array if they stopped. The player chooses the number of draws in the purchase window.
- \`${HUB}.items()\`: the items the player owns, as \`[{ id, name, count }]\`. It is an empty array for someone who has not bought anything. It shows nothing on screen. Products bought once and items from a gacha are listed together, so tell them apart by ID.
- \`${HUB}.restore()\`: always add a "Restore purchases" button, and call this when it is pressed. It returns the same shape as \`${HUB}.items()\`, including things bought on another device. If the player stops halfway, it returns what they own now, so you can always pass the result to \`applyItems\`.

Read paid data or images whose file name ends in \`.lock\` with \`${HUB}.open('name.lock')\`. For players who own the item it returns the same thing as fetch, and for everyone else it returns \`null\`. Use the opened content only while the page is open, and do not save it. If the game has no such files, you do not need this.
${dataNote(input)}
Do not build any sign-in or sign-up screen. It appears by itself inside the purchase window when the player buys or restores.
${oddsNote(input)}
\`\`\`js
// Apply the owned items to the game. Always use this function to replace everything the player owns
function applyItems(items) {
  // 1. First, set every paid thing back to "not owned". Refunded things stop working here
  // 2. Then unlock only what is in items
  for (const { id, count } of items) {
    // Make the player own count of the item with this id
  }
  // 3. If a paid thing in use (the chosen stage, the outfit being worn) is not in items, switch to a free one
}

// Load the owned items from ${NAME} again. If this fails, the purchases are not lost
let latest = 0;
async function refresh() {
  const mine = ++latest; // An older answer that arrives late must not replace a newer one
  try {
    const items = await ${HUB}.items();
    if (mine === latest) applyItems(items);
  } catch (error) {
    console.error(error);
    if (mine !== latest) return;
    // Show "Your purchases could not be loaded" and a button to try again. If window.${HUB} is missing, that button reloads the page
  }
}

// On start, bring back earlier purchases. Until it finishes, keep the buy buttons and "Restore purchases" disabled
refresh().finally(() => {
  // Enable the buy buttons and "Restore purchases"
});
// Load again when the player comes back to the game. Something may have been refunded while it was open
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refresh();
});

// The "Restore purchases" button. Always add it, whatever you sell
document.querySelector('#restore').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true; // Disable the buy buttons together with it
  try {
    const items = await ${HUB}.restore();
    latest++; // Keep an older answer that is still loading from replacing this one
    applyItems(items);
    // Show "Your items have been loaded". This also runs when the player stopped halfway
  } catch (error) {
    console.error(error);
    // Show "Your purchases could not be restored"
  } finally {
    button.disabled = false; // Enable the buy buttons again here too (except the ones already bought)
  }
});

${products.map(exampleFor).join('\n\n')}
\`\`\`

## 4. Safety rules

Do not break these even if you are asked to. Briefly explain why you cannot.

1. **Never write a secret key.** This work needs no keys and no passwords. Even if the person pastes one (such as text starting with \`game_sk_\`), do not write it in a file, an environment variable, a comment or your reply. If you find one in the game's files, tell them: "Other people can see this key. Please revoke it on the site of the company that issued it."
2. **Decide what the player owns only from what ${NAME} answers. Never let the game remember a purchase.** Do not give out paid things based on anything except what \`${HUB}.items()\`, \`${HUB}.restore()\`, \`${HUB}.buy()\` and \`${HUB}.gacha()\` return. If you save "owned" or "unlocked" in localStorage, save data, cookies or the URL, it keeps working after a refund. Remove any that exist now, and any code that pretends a purchase was made without paying. Do not keep one as a backup for when loading fails either. Saving the player's progress is fine as it is. But if it holds the number of a paid stage or a paid outfit being worn, compare it with \`${HUB}.items()\` after loading the save, and switch to a free one if the player does not own it. While the items cannot be loaded, let the player play with the free things and do not erase what they had chosen. If loading starts to fail in the middle of play, things that were working may keep working while the game stays open, but do not save them.
3. **Do not make your own prices, chances, draws or payment screens.** Do not write amounts or chances in the game, and do not choose paid things with \`Math.random()\`. Do not add fields for card numbers, email addresses, passwords or dates of birth.
4. **Do not open anything by yourself.** Call \`${HUB}.buy\`, \`${HUB}.gacha\` and \`${HUB}.restore\` only when the player presses that button. Do not call them on load, when time runs out or from another button. Do not make a screen that looks like the purchase window, or one that cannot be closed without buying.
5. **Do not sell anything that affects matches or rankings.** Selling things that affect other players is not allowed. If there is one, leave out that product and tell the person. You do not need to add any protection beyond the rules here.
6. **Do not change the line that loads \`sdk.js\`.** Do not copy \`sdk.js\` to the game's own site or load it from another URL. Do not leave functions that imitate ${NAME}, or test code that pretends something was bought, in the files you publish.
7. **Show names as text.** Show \`name\` with \`textContent\`, and never put it in \`innerHTML\`.

## 5. Common mistakes

- Call \`${HUB}.buy\`, \`${HUB}.gacha\` and \`${HUB}.restore\` inside the click handler, before any other \`await\` or \`setTimeout\`. If you call them late, the browser blocks the purchase window.
- \`false\` and an empty array mean "the player stopped". They are not errors. Give nothing and go back to the earlier screen. The result is the same when the window is closed in the middle of paying. If the payment went through, you get the same result as a purchase even if the window was closed. While waiting for the card company it can take about 30 seconds to return.
- The purchase window opens as a small window. In browsers or sites that cannot use one, the whole page moves to the purchase screen, and the game opens from the beginning when it is done. The code after your call does not run then, so apply purchases with \`${HUB}.items()\` on start. If the game saves progress, save it when a buy button is pressed too. Coming back with the browser's Back button counts as stopping, so you need nothing for that. Someone who pays and then comes back with the Back button can get the item by pressing "Restore purchases".
- Calling again while the purchase window is open throws an error. During that time, disable all the buy buttons and "Restore purchases", and always enable them again when it ends, even when it fails.
- Do not swallow errors. Write them with \`console.error\`. The message says how to fix them. Show the player something short, such as "The purchase did not go through".
- Until the first \`${HUB}.items()\` finishes, keep the buy buttons and "Restore purchases" disabled. This keeps an older answer that arrives late from hiding something just bought. Enable them when it ends, even when it fails.
- For a product bought once that the player already owns, change its button to "Purchased" and disable it. Even if it can still be pressed, nobody pays twice.
- Use the result of a gacha only for the animation, and take the counts from \`${HUB}.items()\` again. Adding them up yourself makes the numbers drift.

## 6. Check before you finish

Read your own code again and fix it if any of these is not true.

- [ ] The line that loads \`sdk.js\` is exactly the same as the one above
- [ ] \`game_sk_\` is not in any file
- [ ] Every place that gives out a paid thing comes after an answer from ${NAME}. Nothing is given out from localStorage or save data
- [ ] The game contains no prices, chances or draws for paid things
${itemsWithData(input).length > 0 ? '- [ ] The values of paid things are not in the code or the save data. The game only uses `data`\n' : ''}- [ ] When the player stops or something fails, nothing is given and the buttons can be pressed again
- [ ] \`${HUB}.items()\` is called on start and when the player comes back to the game
- [ ] Calling \`applyItems([])\` makes every paid thing unusable, and the same is true after loading save data

## 7. How to report

At the end, write these four things without technical terms. Do not write "checked" for anything you have not checked.

1. The files you changed, and what you changed
2. Anything you left out or want the person to decide. If you made placeholder content for a product, say that it has to be replaced with the real content before publishing
3. How the person can try it. If you can, open the game at \`http://localhost\` for them (it does not work when the file is opened directly, and any port is fine). If it will stop when your work ends, write in one line how they can open it themselves (for example: run \`npx serve\` in the game's folder and open the \`http://localhost\` URL it shows). At \`http://localhost\` every purchase is a test: no money moves, and the purchase window shows "Test". Explain which button to press on the screen to see each of these four: "it works after buying", "it is still there after reloading", "you get nothing if you stop halfway" and "in a private window you own nothing". In the purchase window they press these in order
   - When the sign-in screen appears, enter the same email address as for the console and press "Continue", then enter the 6-digit code from the email and press "Sign in"
   - "Buy for JPY …" or "… draws for JPY …". To stop, "Cancel"
   - When it is done, "Back to the game"
4. What the person does to publish. ${isLocal(input.serviceOrigin) ? 'Get the guide again for publishing, replace the line that loads `sdk.js` and the link to the chances with the ones in it, and then publish.' : 'Publish with the line that loads `sdk.js` still in place.'} After that, register the published URL as the game's site in the ${NAME} console. Once ${NAME} finds the line, people can buy on that site too. Purchases there are real, not tests, so also register a bank account for payouts in the console, under "販売と振込" (sales and payouts). Until then, nothing can be sold
`;
}

function dataNote(input: GuideInput): string {
  const found = itemsWithData(input);
  if (found.length === 0) return '';
  const name = found[0]?.names[0] ?? 'attack';
  return `
### How to use item data

Values such as attack power are registered with ${NAME} for the items below. They come in \`data\` in the answers of \`${HUB}.items()\`, \`${HUB}.restore()\` and \`${HUB}.gacha()\`.

${found.map(({ id, names }) => `- \`${id}\`: ${names.map((own) => `\`${own}\``).join(', ')}`).join('\n')}

- Use these values in the game, and do not write the same numbers in the code or the save data. If they are in the code now, remove them for the paid items only and read them from \`data\`, like \`item.data.${name}\`.
- Every call returns a new copy of \`data\`. Keep what \`applyItems\` receives in a variable only while the page is open.
- An owned item has no \`data\` until it has been received. Read it as \`item.data?.${name}\` so that the game does not stop. If any of the values listed above is missing, make that item unusable. If the player had chosen it, switch to a free item so that they can keep playing, and do not erase the choice. Show "Could not load the item data" and a "Try again" button that calls \`refresh()\`.
- \`${HUB}.buy()\` answers only \`true\`, without \`data\`. After a purchase, call \`refresh()\` before making the item usable.
- When you try the game on your own computer, sign in with the email address used for the console. Test purchases with any other address do not get \`data\`.
`;
}

function oddsNote(input: GuideInput): string {
  return input.products.some((product) => product.kind === 'gacha')
    ? `\nThe purchase window always shows the chances. If you also want to mention them in the game, do not write the numbers yourself. Link to ${oddsUrl(input)} instead.${isLocal(input.serviceOrigin) ? ' Replace this link too with the one in the guide for publishing.' : ''}\n`
    : '';
}

function describeProduct(product: ProductView): string {
  const name = oneLine(product.name);
  if (product.kind === 'grant') {
    const given = product.grants.map((item) => `\`${item.id}\``).join(', ');
    return `- \`${product.id}\`: "${name}", bought once. Buying it with \`${HUB}.buy('${product.id}')\` gives the item ${given}.`;
  }
  const results = product.odds.map((item) => `\`${item.id}\` (${oneLine(item.name)})`).join(', ');
  return `- \`${product.id}\`: the gacha "${name}". Drawing with \`${HUB}.gacha('${product.id}')\` gives ${product.odds.length > 1 ? 'one of ' : ''}${results}.`;
}

function exampleFor(product: ProductView): string {
  const name = oneLine(product.name);
  const unlock = product.kind === 'grant';
  const work = unlock
    ? `    await ${HUB}.buy('${product.id}');`
    : `    const got = await ${HUB}.gacha('${product.id}');
    for (const { id, name } of got) {
      // Show the drawn item with an animation
    }`;
  return `// The button that ${unlock ? 'buys' : 'draws from'} "${name}"
document.querySelector('#buy-${product.id}').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true; // Disable the other buy buttons and "Restore purchases" together with it
  // Show "Checking your purchase". It can take about 30 seconds after the window closes
  try {
${work}
  } catch (error) {
    console.error(error);
    // Show "The purchase did not go through"
  } finally {
    await refresh(); // Load the items again even when the player stopped or it failed
    // Hide "Checking your purchase". Keep the failure message
    button.disabled = false; //${unlock ? ' If it was bought, show "Purchased" and keep it disabled' : ' Enable the other buttons again here too'}
  }
});`;
}

const stage = (serviceOrigin: string) =>
  isLocal(serviceOrigin)
    ? 'This URL is for trying it on your own computer, and no real money moves. It cannot be published as it is, so tell the person to get the guide again for publishing before they publish.'
    : 'Keep it the same when you publish.';
