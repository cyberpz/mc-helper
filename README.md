# MinerBot

Bot Minecraft automatizzato basato su [mineflayer](https://github.com/PrismarineJS/mineflayer) con navigazione pathfinder, farm automatica, gestione inventario smart e notifiche/comandi via Telegram.

---

## Requisiti

- Node.js 18+
- Server Minecraft Java 1.21.x
- Bot Telegram (via [@BotFather](https://t.me/BotFather))

```bash
npm install
```

---

## Configurazione

Crea un file `.env` nella root del progetto:

```env
MC_HOST=indirizzo.server.minecraft
MC_PORT=25565
TELEGRAM_TOKEN=token_del_tuo_bot
CHAT_ID=il_tuo_chat_id
```

### Trovare il CHAT_ID
Avvia il bot Telegram, scrivi un messaggio e visita:
`https://api.telegram.org/bot<TOKEN>/getUpdates`

---

## Avvio

```bash
node bot.js
```

Il bot si connette al server, invia una notifica Telegram e rimane in attesa di comandi.

---

## Comandi

I comandi si inviano **in-game nella chat** oppure **via Telegram**. Le risposte arrivano in entrambi i canali.

È possibile **accodare più comandi** in un unico messaggio — vengono eseguiti in sequenza:
```
!come !collect !deposit
!goto home !drop !compost
```
`!stop` svuota sempre la coda e ferma tutto immediatamente.

---

### Generali

| Comando | Descrizione |
|---|---|
| `!help` | Mostra tutti i comandi disponibili |
| `!status` | Stato, blocchi minati, ❤️ vita, 🍖 fame, tempo sessione |
| `!pos` | Posizione attuale del bot |
| `!inv` | Inventario corrente |
| `!stop` | Ferma tutto, svuota la coda, mostra status e inv |

### Configurazione posizioni

| Comando | Descrizione |
|---|---|
| `!sethome` | Salva la posizione attuale come HOME (persistita in `home.json`) |
| `!setcameretta` | Salva la posizione attuale come punto di riposo idle (persistita in `cameretta.json`) |
| `!setfarm` | Salva la posizione attuale come punto di partenza della farm (persistita in `farm.json`) |

### Navigazione

| Comando | Descrizione |
|---|---|
| `!goto <x> <y> <z>` | Vai alle coordinate specificate |
| `!goto home` | Vai a HOME |
| `!home` | Torna a HOME e deposita tutto nelle chest |
| `!come` | Vieni dalla posizione di chi ha scritto il comando |
| `!follow` | Segui il giocatore finché non arriva un altro comando. Raccoglie item entro 5 blocchi ogni 10s. Si mette in pausa durante l'esecuzione di altri comandi in coda |

### Mining

| Comando | Descrizione |
|---|---|
| `!mine [materiale]` | Avvia il mining automatico. Senza parametro cerca tutti i minerali. Con parametro cerca solo quel tipo (es. `!mine diamond`, `!mine lapis`, `!mine netherite`) |
| `!tunnel <lung> <larg> <alt>` | Scava un tunnel nelle dimensioni specificate |
| `!up <n>` | Sali di `n` blocchi con jump-and-place |
| `!upc [h p l]` | Calibra il timing del salto. Senza args mostra i valori attuali |
| `!collect` | Raccoglie item a terra nel raggio di 15 blocchi |

Materiali supportati: `diamond`, `gold`, `iron`, `coal`, `lapis`, `redstone`, `copper`, `emerald`, `netherite` / `debris` / `ancient`

### Farm

| Comando | Descrizione |
|---|---|
| `!farm [raggio]` | Raccoglie e rippianta i crops maturi entro `raggio` blocchi dalla farm location (default: 50). Prende hoe e semi dai container, concima con bone meal, ara e semina i blocchi vuoti. Non salta per non rovinare le piante. Deposita il raccolto in barili/shulker |
| `!compost` | Va alla farm location, prende semi e sapling dai container entro 16 blocchi e li butta nel composter |

Crops gestite: `wheat`, `carrots`, `potatoes`, `beetroots`

### Inventario & Deposito

| Comando | Descrizione |
|---|---|
| `!deposit` | Deposita gli item negli stack già esistenti nei container vicini. Overflow in shulker box |
| `!drop` | Svuota tutto l'inventario (tranne pickaxe) iterando i container vicini finché non è vuoto |
| `!org` | Loop continuo: va a HOME, svuota l'inventario, drena le shulker depositando in chest dove esiste già uno stack. Gli item senza stack vengono rimessi in shulker per organizzazione manuale. Si ferma con `!stop` |

---

## Comportamenti automatici

### Idle (quando inattivo)
Ogni 2 minuti, se il bot non ha task attivi:
1. Se la fame è < 20 → mangia da inventario o cerca cibo nei container vicini
2. Se la cameretta è impostata e il bot è lontano → ci torna

### Salute bassa
Se la vita scende sotto **10♥**, il bot:
1. Blocca tutti i comandi (eccetto `!stop` e `!status`)
2. Cerca cibo nei container vicini
3. Mangia finché la fame è piena (20/20)
4. Aspetta la rigenerazione naturale fino a 18♥
5. Riprende l'attività precedente

### Anti-drowning
Se il bot è effettivamente in acqua con ossigeno ≤ 5, nuota automaticamente verso la superficie.

---

## Logica deposito

| Funzione | Dove deposita | Quando |
|---|---|---|
| `smartDeposit` | Chest/barrel (stack esistenti) → shulker overflow | `!deposit`, `!home`, fine mining |
| `depositFarmHarvest` | Barrel (stack esistenti) → barrel (spazio) → shulker | Fine `!farm` |
| `depositToChestsOnly` | Chest/barrel (solo stack esistenti) | Durante `!org` |
| `!drop` | Container vicini in sequenza finché inv vuoto | Manuale |

Flusso consigliato: **`!farm`** → deposita in barili/shulker → **`!org`** riorganizza in chest

---

## Struttura file

```
/opt/minecraft-bot/
├── bot.js            # Tutto il codice del bot
├── bot.log           # Log persistente
├── home.json         # Coordinate HOME (!sethome)
├── cameretta.json    # Coordinate punto riposo (!setcameretta)
├── farm.json         # Coordinate farm location (!setfarm)
├── .env              # Variabili d'ambiente (non committare)
└── package.json
```

---

## Minerali supportati (`!mine`)

| Alias | Blocchi |
|---|---|
| `diamond` | diamond_ore, deepslate_diamond_ore |
| `gold` | gold_ore, deepslate_gold_ore |
| `iron` | iron_ore, deepslate_iron_ore |
| `coal` | coal_ore, deepslate_coal_ore |
| `lapis` | lapis_ore, deepslate_lapis_ore |
| `redstone` | redstone_ore, deepslate_redstone_ore |
| `copper` | copper_ore, deepslate_copper_ore |
| `emerald` | emerald_ore, deepslate_emerald_ore |
| `netherite` / `debris` / `ancient` | ancient_debris |
