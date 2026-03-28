require('dotenv').config()
const mineflayer = require('mineflayer')
const { pathfinder, Movements, goals: { GoalBlock, GoalNear, GoalY } } = require('mineflayer-pathfinder')
const TelegramBot = require('node-telegram-bot-api')
const Vec3 = require('vec3')
const fs = require('fs')
const path = require('path')

const LOG_FILE = path.join(__dirname, 'bot.log')
const logStream = fs.createWriteStream(LOG_FILE, { flags: 'a' })

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`
  console.log(line)
  logStream.write(line + '\n')
}

const telegram = new TelegramBot(process.env.TELEGRAM_TOKEN, { polling: true })
const CHAT_ID = process.env.CHAT_ID

function notify(msg) {
  log(msg)
  telegram.sendMessage(CHAT_ID, msg).catch(console.error)
}

telegram.on('message', (msg) => {
  // Accetta solo messaggi dal CHAT_ID autorizzato
  if (String(msg.chat.id) !== String(CHAT_ID)) return
  const text = msg.text?.trim()
  if (!text) return
  const parts = text.split(/\s+/)
  const cmd = parts[0].toLowerCase()
  if (!cmd.startsWith('!')) return
  log(`[telegram] ${cmd} ${parts.slice(1).join(' ')}`)
  handleCommand('telegram', cmd, parts.slice(1)).catch(e => notify(`❌ ${e.message}`))
})

const bot = mineflayer.createBot({
  host: process.env.MC_HOST,
  port: parseInt(process.env.MC_PORT),
  username: 'MinerBot',
  version: '1.21.11'
})

bot.loadPlugin(pathfinder)

function botChat(msg) {
  log(`[bot → chat] ${msg}`)
  if (bot.entity) bot.chat(msg)
  telegram.sendMessage(CHAT_ID, msg).catch(() => {})
}

const ORE_TARGETS = [
  'diamond_ore', 'deepslate_diamond_ore',
  'gold_ore', 'deepslate_gold_ore',
  'iron_ore', 'deepslate_iron_ore',
  'coal_ore', 'deepslate_coal_ore',
  'lapis_ore', 'deepslate_lapis_ore',
  'redstone_ore', 'deepslate_redstone_ore',
  'copper_ore', 'deepslate_copper_ore',
  'emerald_ore', 'deepslate_emerald_ore',
  'ancient_debris'
]

const ORE_EMOJI = {
  diamond_ore: '💎', deepslate_diamond_ore: '💎',
  gold_ore: '🥇', deepslate_gold_ore: '🥇',
  iron_ore: '🔩', deepslate_iron_ore: '🔩',
  coal_ore: '🪨', deepslate_coal_ore: '🪨',
  lapis_ore: '🔵', deepslate_lapis_ore: '🔵',
  redstone_ore: '🔴', deepslate_redstone_ore: '🔴',
  copper_ore: '🟠', deepslate_copper_ore: '🟠',
  emerald_ore: '💚', deepslate_emerald_ore: '💚',
  ancient_debris: '🌋'
}

// Alias: nome semplice → blocchi corrispondenti
const ORE_ALIASES = {
  diamond:   ['diamond_ore', 'deepslate_diamond_ore'],
  gold:      ['gold_ore', 'deepslate_gold_ore'],
  iron:      ['iron_ore', 'deepslate_iron_ore'],
  coal:      ['coal_ore', 'deepslate_coal_ore'],
  lapis:     ['lapis_ore', 'deepslate_lapis_ore'],
  redstone:  ['redstone_ore', 'deepslate_redstone_ore'],
  copper:    ['copper_ore', 'deepslate_copper_ore'],
  emerald:   ['emerald_ore', 'deepslate_emerald_ore'],
  debris:    ['ancient_debris'],
  ancient:   ['ancient_debris'],
  netherite: ['ancient_debris'],
}

let activeOreTargets = ORE_TARGETS

let isMining = false
let isDepositing = false
let isNavigating = false  // true mentre pathfinder è attivo per mining/explore
let blocksMined = 0
let sessionStart = Date.now()
const failedBlocks = new Map() // posizione -> timestamp ultimo fallimento
const BLOCK_RETRY_MS = 60000  // riprova dopo 60s

// Parametri calibrabili jump-and-place (modificabili con !upc)
const jumpCfg = {
  heightThreshold: 1,    // altezza minima guadagnata prima di piazzare (blocchi)
  pollMs: 40,            // intervallo polling altezza (ms)
  landMs: 90,            // pausa stabilizzazione dopo atterraggio (ms)
}

const HOME_FILE = path.join(__dirname, 'home.json')
let HOME = (() => {
  try { return JSON.parse(fs.readFileSync(HOME_FILE, 'utf8')) } catch { return { x: -24, y: 64, z: -189 } }
})()

const CAMERETTA_FILE = path.join(__dirname, 'cameretta.json')
let CAMERETTA = (() => {
  try { return JSON.parse(fs.readFileSync(CAMERETTA_FILE, 'utf8')) } catch { return null }
})()

const FARM_FILE = path.join(__dirname, 'farm.json')
let FARM_LOCATION = (() => {
  try { return JSON.parse(fs.readFileSync(FARM_FILE, 'utf8')) } catch { return null }
})()

bot.once('spawn', async () => {
  notify('🤖 MinerBot connesso!\n📍 Posizione: ' + formatPos(bot.entity.position))

  const mcData = require('minecraft-data')(bot.version)
  const movements = new Movements(bot, mcData)
  movements.canDig = true
  movements.digCost = 2          // scavare ha un costo basso ma non nullo
  movements.allowSprinting = true
  movements.allowParkour = true  // permetti salti sui bordi per sbloccarsi
  movements.allowFreeMotion = true  // permetti movimenti liberi quando bloccato
  movements.liquidCost = 100     // evita l'acqua ma non è impossibile (era Infinity)
  movements.maxDropDown = 4      // può cadere fino a 4 blocchi senza farsi male
  bot.pathfinder.setMovements(movements)

  notify('💤 In attesa di comandi. Scrivi !help per la lista.')
  idleLoop().catch(e => log(`idleLoop err: ${e.message}`))
})

// Materiali usabili per pillar (in ordine di preferenza, evita blocchi preziosi)
const PILLAR_BLOCKS = [
  'cobblestone', 'dirt', 'gravel', 'netherrack', 'stone',
  'deepslate', 'cobbled_deepslate', 'sandstone', 'red_sandstone',
  'sand', 'red_sand', 'tuff', 'calcite', 'diorite', 'andesite', 'granite',
  'blackstone', 'basalt', 'mud', 'clay'
]

async function equipPillarBlock() {
  for (const name of PILLAR_BLOCKS) {
    const item = bot.inventory.items().find(i => i.name === name)
    if (item) {
      await bot.equip(item, 'hand')
      return true
    }
  }
  return false
}

// Sali di `blocks` blocchi piazzando blocchi sotto di te durante il salto.
// Timing critico: piazza al picco del salto (velocità Y attraversa lo zero).
async function jumpAndPlace(blocks) {
  const hasBlock = await equipPillarBlock()
  if (!hasBlock) {
    log('jumpAndPlace: nessun blocco disponibile per il pillar')
    return
  }

  const startY = Math.floor(bot.entity.position.y)
  const targetY = startY + blocks

  // Guarda sempre in giù per poter piazzare sotto i piedi
  await bot.look(bot.entity.yaw, Math.PI / 2)

  let placed = 0
  let failedAttempts = 0
  const MAX_FAILS = 15

  while (Math.floor(bot.entity.position.y) < targetY) {
    if (failedAttempts >= MAX_FAILS) {
      log(`jumpAndPlace: troppi errori, interrompo`)
      break
    }

    // assicurati di essere a terra prima di saltare
    if (!bot.entity.onGround) {
      for (let i = 0; i < 20; i++) { await sleep(25); if (bot.entity.onGround) break }
    }

    const floorY = bot.entity.position.y

    // Salta e rilascia subito
    bot.setControlState('jump', true)
    await sleep(50)
    bot.setControlState('jump', false)

    // Aspetta di aver guadagnato abbastanza altezza
    for (let i = 0; i < 12; i++) {
      await sleep(jumpCfg.pollMs)
      if (bot.entity.position.y >= floorY + jumpCfg.heightThreshold) break
    }

    // Scansiona verso il basso per trovare il primo blocco solido di riferimento
    let refBlock = null
    for (let dy = -1; dy >= -5; dy--) {
      const b = bot.blockAt(bot.entity.position.offset(0, dy, 0))
      if (b && b.name !== 'air' && !NEVER_DIG.has(b.name)) { refBlock = b; break }
    }

    if (refBlock) {
      try {
        await bot.placeBlock(refBlock, new Vec3(0, 1, 0))
        placed++
        failedAttempts = 0
        log(`jumpAndPlace: ${placed}/${blocks} a y:${Math.floor(bot.entity.position.y)}`)
      } catch (e) {
        failedAttempts++
        log(`jumpAndPlace err (${failedAttempts}/${MAX_FAILS}): ${e.message}`)
      }
    } else {
      failedAttempts++
      log(`jumpAndPlace: nessun blocco sotto (${failedAttempts}/${MAX_FAILS})`)
    }

    // Aspetta atterraggio (cade ~300-400ms dopo il picco)
    for (let i = 0; i < 30; i++) {
      await sleep(20)
      if (bot.entity.onGround) break
    }
    // Stabilizzazione
    await sleep(jumpCfg.landMs)
  }

  log(`jumpAndPlace: salito di ${placed} blocchi, ora a y:${Math.floor(bot.entity.position.y)}`)
}

const PICKAXE_PRIORITY = [
  'netherite_pickaxe',
  'diamond_pickaxe',
  'iron_pickaxe',
  'stone_pickaxe',
  'wooden_pickaxe'
]

async function equipBestPickaxe() {
  for (const name of PICKAXE_PRIORITY) {
    const item = bot.inventory.items().find(i => i.name === name)
    if (item) {
      await bot.equip(item, 'hand')
      return
    }
  }
}

async function placeWaterAtFeet() {
  const waterBucket = bot.inventory.items().find(i => i.name === 'water_bucket')
  if (!waterBucket) { log('placeWater: nessun secchiello d\'acqua'); return }
  try {
    await bot.equip(waterBucket, 'hand')
    await bot.look(bot.entity.yaw, Math.PI / 2)  // guarda in giù
    await sleep(100)
    await bot.activateItem()
    log(`💧 Acqua piazzata a y:${Math.floor(bot.entity.position.y)}`)

    // Attendi che l'acqua si stabilizzi, poi raccoglila
    await sleep(600)
    const emptyBucket = bot.inventory.items().find(i => i.name === 'bucket')
    if (emptyBucket) {
      await bot.equip(emptyBucket, 'hand')
      // trova il blocco acqua sotto o ai piedi
      for (let dy = 0; dy >= -2; dy--) {
        const wb = bot.blockAt(bot.entity.position.offset(0, dy, 0))
        if (wb && (wb.name === 'water' || wb.name === 'flowing_water')) {
          await bot.lookAt(wb.position.offset(0.5, 0.5, 0.5))
          await sleep(100)
          await bot.activateBlock(wb)
          log(`💧 Acqua raccolta a y:${wb.position.y}`)
          break
        }
      }
    }
  } catch (e) {
    log(`placeWater err: ${e.message}`)
  }
}

async function goToLevel(targetY) {
  if (bot.entity.position.y <= targetY) return
  notify(`⬇️ Scendo a y:${targetY} (sono a y:${Math.floor(bot.entity.position.y)})`)
  await digDown(targetY)
  await placeWaterAtFeet()
  notify(`✅ Sono a y:${Math.floor(bot.entity.position.y)}`)
}

async function digDown(targetY) {
  await equipBestPickaxe()
  let lastY = bot.entity.position.y
  let stuckTicks = 0

  while (bot.entity.position.y > targetY) {
    if (currentTask === null) break  // stop richiesto

    const feet = bot.entity.position
    // i due blocchi che occupa il bot + quello sotto i piedi
    const b0 = bot.blockAt(feet.offset(0, -1, 0))  // sotto i piedi
    const b1 = bot.blockAt(feet.offset(0,  0, 0))  // piedi
    const b2 = bot.blockAt(feet.offset(0,  1, 0))  // testa

    // se c'è aria sotto cade da solo — aspetta
    if (!b0 || b0.name === 'air') {
      await bot.waitForTicks(5)
      stuckTicks = 0
      lastY = bot.entity.position.y
      continue
    }

    // scava i tre blocchi (testa, piedi, sotto) se scavabili
    for (const b of [b2, b1, b0]) {
      if (b && b.diggable && b.name !== 'air') {
        try {
          await bot.lookAt(b.position.offset(0.5, 0.5, 0.5))
          await bot.dig(b)
        } catch (e) {
          log(`digDown dig err: ${e.message}`)
        }
      }
    }

    await bot.waitForTicks(2)

    if (Math.abs(bot.entity.position.y - lastY) < 0.05) {
      stuckTicks++
      if (stuckTicks > 40) {
        log(`digDown stuck a y:${Math.floor(feet.y)} (b0=${b0?.name} b1=${b1?.name} b2=${b2?.name})`)
        break
      }
    } else {
      stuckTicks = 0
      lastY = bot.entity.position.y
    }
  }
}

async function collectItems(radius = 15) {
  if (isNavigating) return  // non interrompere navigazione attiva
  const items = Object.values(bot.entities).filter(e =>
    e.name === 'item' &&
    bot.entity.position.distanceTo(e.position) <= radius
  )
  if (items.length === 0) return

  log(`🧲 Raccolgo ${items.length} oggetti a terra`)
  for (const item of items) {
    if (bot.entity.position.distanceTo(item.position) <= 1.5) continue
    try {
      await withTimeout(
        bot.pathfinder.goto(new GoalNear(item.position.x, item.position.y, item.position.z, 1)),
        8000
      )
    } catch (e) {
      if (e.message === 'timeout') bot.pathfinder.stop()
    }
  }
}

const MINERAL_ITEMS = [
  'diamond', 'gold_ingot', 'raw_gold', 'iron_ingot', 'raw_iron', 'coal',
  'diamond_ore', 'deepslate_diamond_ore', 'gold_ore', 'deepslate_gold_ore',
  'iron_ore', 'deepslate_iron_ore', 'coal_ore', 'deepslate_coal_ore'
]
const DEPOSIT_STACK_SIZE = 16  // torna a casa quando raggiungi 16 pezzi di un minerale

function countMinerals() {
  return bot.inventory.items()
    .filter(i => MINERAL_ITEMS.includes(i.name))
    .reduce((sum, i) => sum + i.count, 0)
}

function shouldDeposit() {
  return bot.inventory.items().some(i => MINERAL_ITEMS.includes(i.name) && i.count >= DEPOSIT_STACK_SIZE)
}

const TOOL_KEYWORDS = ['pickaxe', 'shovel', 'axe', 'hoe', 'sword', 'helmet', 'chestplate', 'leggings', 'boots', 'shield', 'bow', 'crossbow', 'trident', 'flint_and_steel', 'water_bucket']

function isTool(itemName) {
  return TOOL_KEYWORDS.some(k => itemName.includes(k))
}

function findAllContainers(maxDistance = 16) {
  const mcData = require('minecraft-data')(bot.version)
  const containerNames = [
    'chest', 'trapped_chest', 'barrel',
    ...Object.keys(mcData.blocksByName).filter(n => n.includes('shulker_box'))
  ]
  const ids = containerNames.map(n => mcData.blocksByName[n]?.id).filter(Boolean)
  const positions = bot.findBlocks({ matching: ids, maxDistance, count: 20 })
  return positions.map(pos => bot.blockAt(pos)).filter(Boolean)
}

async function depositMinerals(firstOnly = false, depositTools = false) {
  //if (isDepositing) return
  isDepositing = true
  notify(`🏠 Vado a depositare (${countMinerals()} minerali)...`)

  try {
    // 1. Cerca container vicino alla posizione attuale, fallback a HOME
    let containers = findAllContainers(32)
    if (containers.length === 0) {
      log(`Nessun container vicino, vado a HOME...`)
      try {
        await withTimeout(
          bot.pathfinder.goto(new GoalNear(HOME.x, HOME.y, HOME.z, 3)),
          60000
        )
      } catch (e) {
        if (e.message === 'timeout') bot.pathfinder.stop()
        notify(`⚠️ Non riesco ad arrivare a casa: ${e.message}`)
        return
      }
      containers = findAllContainers(16)
    }

    if (containers.length === 0) {
      notify(`⚠️ Nessun container trovato`)
      return
    }

    // Ordina per distanza dalla posizione attuale
    containers.sort((a, b) =>
      bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position)
    )
    log(`📦 Trovati ${containers.length} container, il più vicino: ${containers[0].name} a ${formatPos(containers[0].position)}`)

    const gotoBlock = async (block) => {
      await sleep(300)
      await withTimeout(
        bot.pathfinder.goto(new GoalNear(block.position.x, block.position.y, block.position.z, 2)),
        30000
      )
    }

    const myTools = new Set(bot.inventory.items().filter(i => isTool(i.name)).map(i => i.name))
    let deposited = false

    for (const containerBlock of containers) {
      log(`📦 Apro ${containerBlock.name} a ${formatPos(containerBlock.position)}`)

      // Naviga al container
      try {
        await gotoBlock(containerBlock)
      } catch (e) {
        if (e.message.includes('stopped')) {
          await sleep(600)
          try { await gotoBlock(containerBlock) } catch (e2) {
            log(`Salto ${containerBlock.name}: ${e2.message}`)
            continue
          }
        } else {
          log(`Salto ${containerBlock.name}: ${e.message}`)
          continue
        }
      }

      let chest
      try {
        chest = await bot.openChest(containerBlock)
        await sleep(300)
      } catch (e) {
        log(`Errore apertura ${containerBlock.name}: ${e.message}`)
        continue
      }

      // Deposita (solo nel primo container raggiungibile)
      if (!deposited) {
        for (const item of bot.inventory.items()) {
          if (!depositTools && isTool(item.name)) continue
          try {
            await chest.deposit(item.type, null, item.count)
            log(`📦 Depositato: ${item.count}x ${item.name}`)
          } catch (e) {
            log(`deposit err ${item.name}: ${e.message}`)
          }
        }
        deposited = true
      }

      // Prendi tools mancanti da questo container
      for (const item of chest.containerItems()) {
        if (!isTool(item.name) || myTools.has(item.name)) continue
        try {
          await chest.withdraw(item.type, null, 1)
          myTools.add(item.name)
          log(`🔧 Preso: ${item.name} da ${containerBlock.name}`)
        } catch (e) {
          log(`withdraw err ${item.name}: ${e.message}`)
        }
      }

      chest.close()
      await sleep(200)

      if (firstOnly) break  // dopo farm: fermati alla prima chest
    }

    notify(`✅ Deposito completato | Tools: ${[...myTools].join(', ') || 'nessuno'} | Blocchi: ${blocksMined}`)
  } catch (e) {
    notify(`❌ Errore deposito: ${e.message}`)
  } finally {
    isDepositing = false
  }
}

function isNearHome(radius = 20) {
  // Usa distanza 2D orizzontale (ignora Y) per non triggerare sotto casa in miniera
  const dx = bot.entity.position.x - HOME.x
  const dz = bot.entity.position.z - HOME.z
  return Math.sqrt(dx * dx + dz * dz) <= radius
}

async function moveAwayFromHome() {
  log(`⚠️ Troppo vicino a casa (raggio 20), mi allontano prima di minare...`)
  botChat(`⚠️ Troppo vicino a casa, mi allontano...`)
  isNavigating = true
  try {
    await safeGoto(HOME.x, bot.entity.position.y, HOME.z + 40, 3, 30000)
  } finally {
    isNavigating = false
  }
}

async function mineLoop() {
  while (true) {
    if (currentTask !== 'mining') break
    // Pausa se sta mangiando — aspetta che finisca
    while (isEating) await sleep(500)

    // se troppo vicino a casa, allontanati prima di minare
    //if (isNearHome(20)) {
      //await moveAwayFromHome()
      //continue
    //}

    // se non ha nessuna pickaxe, torna a casa a prenderla (una volta sola)
    if (!bot.inventory.items().find(i => PICKAXE_PRIORITY.includes(i.name))) {
      botChat('⚠️ Nessuna pickaxe! Torno a casa...')
      await depositMinerals()
      if (!bot.inventory.items().find(i => PICKAXE_PRIORITY.includes(i.name))) {
        currentTask = null
        isMining = false
        notify('🛑 Nessuna pickaxe disponibile in inventario né in chest. Mining fermato.')
        botChat('🛑 Nessuna pickaxe trovata. Fermato.')
        break
      }
      continue
    }

    // se ha raggiunto uno stack da 16, torna a casa a depositare
    if (shouldDeposit()) {
      await depositMinerals()
      continue
    }

    if (isInventoryFull()) {
      await depositMinerals()
      continue
    }

    const ore = findNearestOre()

    if (ore) {
      await mineOre(ore)
    } else {
      await explore()
    }

    await sleep(200)
  }
}

function isNearWater(pos, radius = 3) {
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dz = -radius; dz <= radius; dz++) {
        const b = bot.blockAt(pos.offset(dx, dy, dz))
        if (b && (b.name === 'water' || b.name === 'flowing_water' || b.name === 'lava' || b.name === 'flowing_lava')) {
          return true
        }
      }
    }
  }
  return false
}

function blockKey(pos) {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`
}

function isBlockFailed(pos) {
  const key = blockKey(pos)
  const ts = failedBlocks.get(key)
  if (!ts) return false
  if (Date.now() - ts > BLOCK_RETRY_MS) {
    failedBlocks.delete(key)
    return false
  }
  return true
}

function markBlockFailed(pos) {
  failedBlocks.set(blockKey(pos), Date.now())
}

function findNearestOre() {
  const mcData = require('minecraft-data')(bot.version)
  const botY = bot.entity.position.y
  let nearest = null
  let nearestDist = Infinity

  for (const target of activeOreTargets) {
    const blocks = bot.findBlocks({
      matching: mcData.blocksByName[target]?.id,
      maxDistance: 320,
      count: 10
    })

    for (const pos of blocks) {
      if (Math.abs(pos.y - botY) > 10) continue  // ignora minerali lontani in Y
      const block = bot.blockAt(pos)
      if (!block || isBlockFailed(pos)) continue
      const dist = bot.entity.position.distanceTo(pos)
      if (dist < nearestDist) {
        nearest = block
        nearestDist = dist
      }
    }
  }

  if (nearest) {
    log(`🔍 Minerale trovato: ${nearest.name} a ${formatPos(nearest.position)} (dist: ${Math.floor(nearestDist)})`)
  } else {
    log(`🔍 Nessun minerale nel raggio 32 (Y±10 da ${Math.floor(botY)})`)
  }

  return nearest
}

// Navigazione sicura: gestisce il cascade "Path was stopped" con retry e attesa idle
async function safeGoto(x, y, z, radius = 2, ms = 8000) {
  for (let attempt = 0; attempt < 2; attempt++) {
    await sleep(150)  // piccola pausa per garantire che il pathfinder sia idle
    try {
      await withTimeout(bot.pathfinder.goto(new GoalNear(x, y, z, radius)), ms)
      return true
    } catch (e) {
      bot.pathfinder.stop()
      await sleep(700)  // attendi che lo stop propaghi prima del prossimo tentativo
      if (attempt === 0 && (e.message === 'timeout' || e.message.includes('stopped'))) continue
      return false
    }
  }
  return false
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
  ])
}

async function mineOre(block) {
  const name = block.name
  const emoji = ORE_EMOJI[name] || '⛏️'

  if (isNearWater(block.position)) {
    log(`⚠️ Skippato ${name} a ${formatPos(block.position)}: acqua/lava vicina`)
    markBlockFailed(block.position)
    return
  }

  const dist = bot.entity.position.distanceTo(block.position)

  // Se l'ore è già a portata di mano, scava direttamente senza pathfinder
  if (dist <= 3.5) {
    const fresh = bot.blockAt(block.position)
    if (fresh && fresh.name === name && bot.canDigBlock(fresh)) {
      try {
        await equipBestPickaxe()
        await bot.lookAt(block.position.offset(0.5, 0.5, 0.5))
        await bot.dig(fresh)
        blocksMined++
        log(`${emoji} Minato (vicino) ${name} a ${formatPos(block.position)} | Totale: ${blocksMined}`)
        return
      } catch (e) {
        log(`Dig diretto fallito (${blockKey(block.position)}): ${e.message}`)
      }
    }
  }

  try {
    // GoalNear: arriva entro 2 blocchi dall'ore (posizione adiacente per poter scavare)
    isNavigating = true
    await withTimeout(bot.pathfinder.goto(new GoalNear(
      block.position.x,
      block.position.y,
      block.position.z,
      2
    )), 8000)
    isNavigating = false

    // rileggi il blocco (potrebbe essere cambiato)
    const fresh = bot.blockAt(block.position)
    if (fresh && fresh.name === name && bot.canDigBlock(fresh)) {
      await equipBestPickaxe()
      await bot.dig(fresh)
      blocksMined++
      log(`${emoji} Minato ${name} a ${formatPos(block.position)} | Totale: ${blocksMined}`)
    }
  } catch (e) {
    isNavigating = false
    log(`Errore mining (${blockKey(block.position)}): ${e.message}`)
    if (e.message === 'timeout') {
      bot.pathfinder.stop()
      await sleep(800)
    } else if (e.message.includes('stopped')) {
      await sleep(500)
    }
    markBlockFailed(block.position)
  }
}

// direzione tunnel: 0=sud(+z), 1=ovest(-x), 2=nord(-z), 3=est(+x)
let tunnelDir = 0
let tunnelSteps = 0
const TUNNEL_TURN_EVERY = 32 // cambia direzione ogni 32 blocchi

const NEVER_DIG = new Set([
  'chest', 'trapped_chest', 'barrel', 'ender_chest',
  'furnace', 'blast_furnace', 'smoker', 'crafting_table',
  'enchanting_table', 'anvil', 'chipped_anvil', 'damaged_anvil',
  'beacon', 'shulker_box', 'hopper', 'dropper', 'dispenser',
  'spawner', 'bedrock'
])

async function digBlock(pos) {
  const b = bot.blockAt(new Vec3(pos.x, pos.y, pos.z))
  if (b && b.diggable && b.name !== 'air' && !NEVER_DIG.has(b.name)) {
    try {
      await equipBestPickaxe()
      await bot.dig(b)
    } catch (e) {}
  }
}

async function explore() {
  const pos = bot.entity.position
  const x = Math.floor(pos.x)
  const y = Math.floor(pos.y)
  const z = Math.floor(pos.z)

  // vettore direzione tunnel corrente
  const dirs = [
    { dx: 0, dz: 1 },   // sud
    { dx: -1, dz: 0 },  // ovest
    { dx: 0, dz: -1 },  // nord
    { dx: 1, dz: 0 },   // est
  ]
  const { dx, dz } = dirs[tunnelDir % 4]

  // controlla acqua/lava nella direzione del tunnel prima di scavare
  const checkPos = { x: x + dx, y, z: z + dz }
  if (isNearWater(bot.entity.position, 3)) {
    log(`⚠️ Acqua rilevata, cambio direzione tunnel`)
    tunnelDir++
    tunnelSteps = 0
    return
  }

  // scava tunnel 1 largo x 2 alto nella direzione corrente
  for (let step = 1; step <= 2; step++) {
    const tx = x + dx * step
    const tz = z + dz * step
    await digBlock({ x: tx, y: y,     z: tz })  // blocco ai piedi
    await digBlock({ x: tx, y: y + 1, z: tz })  // blocco alla testa
  }

  // muoviti in avanti con pathfinder verso il blocco scavato
  const target = { x: x + dx, y, z: z + dz }
  try {
    await withTimeout(
      bot.pathfinder.goto(new GoalBlock(target.x, target.y, target.z)),
      5000
    )
  } catch (e) {
    // se non riesce nemmeno a muoversi, forza movimento
    bot.setControlState('forward', true)
    await sleep(600)
    bot.setControlState('forward', false)
    if (e.message === 'timeout') bot.pathfinder.stop()
  }

  tunnelSteps++
  if (tunnelSteps >= TUNNEL_TURN_EVERY) {
    tunnelDir++
    tunnelSteps = 0
    // resetta la blacklist: ora siamo in una zona nuova
    failedBlocks.clear()
    log(`🔄 Cambio direzione tunnel → dir ${tunnelDir % 4}`)
  }
}

function isInventoryFull() {
  const emptySlots = bot.inventory.emptySlotCount()
  return emptySlots === 0
}

function formatPos(pos) {
  return `x:${Math.floor(pos.x)} y:${Math.floor(pos.y)} z:${Math.floor(pos.z)}`
}

function getSessionTime() {
  const diff = Date.now() - sessionStart
  const mins = Math.floor(diff / 60000)
  const secs = Math.floor((diff % 60000) / 1000)
  return `${mins}m ${secs}s`
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

let isSurfacing = false
bot.on('breath', async () => {
  if (bot.oxygenLevel > 5 || isSurfacing) return
  // Verifica che il bot sia effettivamente in acqua — oxygenLevel può restare 0 anche sulla terra
  const body = bot.blockAt(bot.entity.position)
  const head = bot.blockAt(bot.entity.position.offset(0, 1, 0))
  const inWater = bot.entity.isInWater
    || body?.name === 'water'
    || head?.name === 'water'
  if (!inWater) return
  isSurfacing = true
  log(`🌊 Ossigeno basso (${bot.oxygenLevel}), salgo in superficie!`)
  bot.pathfinder.stop()
  await bot.look(bot.entity.yaw, -Math.PI / 2)
  bot.setControlState('jump', true)
  for (let i = 0; i < 60; i++) {
    await sleep(100)
    const h = bot.blockAt(bot.entity.position.offset(0, 1, 0))
    if (!h || h.name !== 'water') break
  }
  bot.setControlState('jump', false)
  isSurfacing = false
  log(`🌊 Fuori dall'acqua`)
})

let isEating = false

function getFoodNames() {
  const mcData = require('minecraft-data')(bot.version)
  return new Set(Object.keys(mcData.foodsByName))
}

function getFoodItems() {
  const names = getFoodNames()
  return bot.inventory.items().filter(i => names.has(i.name))
}

function bestFood(foods) {
  const mcData = require('minecraft-data')(bot.version)
  return foods.reduce((a, b) => {
    const fa = (mcData.foodsByName[a.name]?.foodPoints ?? 0) + (mcData.foodsByName[a.name]?.saturation ?? 0)
    const fb = (mcData.foodsByName[b.name]?.foodPoints ?? 0) + (mcData.foodsByName[b.name]?.saturation ?? 0)
    return fa >= fb ? a : b
  })
}

async function collectFoodFromContainers() {
  const mcData = require('minecraft-data')(bot.version)
  const foodNames = getFoodNames()

  // Cerca container vicini, fallback a HOME
  let containers = findAllContainers(32)
  if (containers.length === 0) {
    log('🍖 Nessun container vicino, vado a HOME...')
    await safeGoto(HOME.x, HOME.y, HOME.z, 3, 60000)
    containers = findAllContainers(16)
  }

  // Ordina per distanza
  containers.sort((a, b) =>
    bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position)
  )

  // Stila lista cibo disponibile in tutti i container prima di muoversi
  const foodInventory = []  // { containerBlock, item, foodPoints }
  for (const cb of containers) {
    const reached = await safeGoto(cb.position.x, cb.position.y, cb.position.z, 2, 15000)
    if (!reached) continue
    let chest
    try {
      chest = await bot.openChest(cb)
      await sleep(200)
    } catch (e) { log(`eatFood open err: ${e.message}`); continue }

    for (const item of chest.containerItems()) {
      if (!foodNames.has(item.name)) continue
      const fp = (mcData.foodsByName[item.name]?.foodPoints ?? 0) + (mcData.foodsByName[item.name]?.saturation ?? 0)
      foodInventory.push({ chest, cb, item, fp })
    }

    if (foodInventory.length > 0) {
      // Ordina per qualità e prendi il migliore disponibile (fino a 16 pezzi)
      foodInventory.sort((a, b) => b.fp - a.fp)
      const best = foodInventory[0]
      const take = Math.min(best.item.count, 16)
      log(`🍖 Lista cibo in ${cb.name}: ${foodInventory.map(f => `${f.item.name}(${f.item.count})`).join(', ')}`)
      log(`🍖 Prendo il migliore: ${take}x ${best.item.name} (punti: ${best.fp})`)
      try {
        await best.chest.withdraw(best.item.type, null, take)
      } catch (e) { log(`eatFood withdraw err: ${e.message}`) }
      chest.close()
      break
    }
    chest.close()
  }
}

async function eatUntilFull() {
  if (isEating) return
  isEating = true
  lastEatAttempt = Date.now()
  const prevTask = currentTask
  currentTask = 'eating'
  bot.pathfinder.stop()
  bot.clearControlStates()
  notify(`🍖 Vita bassa (${Math.floor(bot.health)}/20), cerco cibo nei container...`)

  try {
    // 1. Vai subito a cercare cibo nei container (sempre, non solo se inv vuoto)
    await collectFoodFromContainers()

    // 2. Mangia finché fame = 20, poi aspetta rigenerazione vita >= 18
    while (bot.health < 18 && currentTask === 'eating') {
      if (bot.food < 20) {
        // Stomaco non pieno: mangia
        const foods = getFoodItems()
        if (foods.length === 0) {
          await collectFoodFromContainers()
          if (getFoodItems().length === 0) { log('🍖 Nessun cibo trovato'); break }
        }
        try {
          const food = bestFood(getFoodItems())
          await bot.equip(food, 'hand')
          await bot.consume()
          await sleep(500)
        } catch (e) {
          log(`eat err: ${e.message}`)
          break
        }
      } else {
        // Stomaco pieno: aspetta rigenerazione naturale (1 cuore ogni 4s)
        await sleep(1000)
      }
    }

    notify(`✅ Mangiato — vita: ${Math.floor(bot.health)}/20 fame: ${bot.food}/20`)
  } catch (e) {
    log(`eatUntilFull err: ${e.message}`)
  } finally {
    isEating = false
    currentTask = prevTask
  }
}

let lastEatAttempt = 0
bot.on('health', () => {
  if (bot.health <= 10 && !isEating && Date.now() - lastEatAttempt > 30000) {
    lastEatAttempt = Date.now()
    eatUntilFull().catch(e => log(`eatUntilFull err: ${e.message}`))
  }
})

// ── IDLE LOOP ─────────────────────────────────────────────────────────────────
async function idleLoop() {
  while (true) {
    await sleep(120000)
    if (currentTask !== null || isEating || isNavigating || queueRunning) continue

    // 1. Recupera fame se < 20
    if (bot.food < 20) {
      let foods = getFoodItems()
      if (foods.length === 0) {
        // cerca cibo nei container vicini (solo se siamo fermi)
        await collectFoodFromContainers()
        foods = getFoodItems()
      }
      if (foods.length > 0) {
        try {
          const food = bestFood(foods)
          await bot.equip(food, 'hand')
          await bot.consume()
          log(`😴 Idle: mangiato ${food.name} (fame: ${bot.food}/20)`)
        } catch (e) { log(`idle eat err: ${e.message}`) }
      }
      continue
    }

    // 2. Vai alla cameretta se impostata e non ci siamo già
    if (CAMERETTA) {
      const dist2D = Math.sqrt(
        (bot.entity.position.x - CAMERETTA.x) ** 2 +
        (bot.entity.position.z - CAMERETTA.z) ** 2
      )
      if (dist2D > 3) {
        log(`😴 Idle: torno alla cameretta...`)
        await safeGoto(CAMERETTA.x, CAMERETTA.y, CAMERETTA.z, 1, 20000)
      }
    }
  }
}

// ── COMANDI CHAT IN-GAME ─────────────────────────────────────────────────────

let currentTask = null  // 'mining' | 'tunnel' | null
let collectInterval = null

const COMMANDS = {
  '!help':      { desc: '!help — mostra i comandi disponibili' },
  '!mine':      { desc: '!mine — avvia il mining automatico' },
  '!stop':      { desc: '!stop — ferma qualsiasi attività' },
  '!pos':       { desc: '!pos — mostra posizione attuale' },
  '!status':    { desc: '!status — stato del bot' },
  '!inventory': { desc: '!inventory — mostra inventario corrente' },
  '!home':      { desc: '!home — torna a casa e deposita tutto' },
  '!tunnel':    { desc: '!tunnel <lunghezza> <larghezza> <altezza> — scava un tunnel' },
  '!up':        { desc: '!up <n> — sali di n blocchi con jump-and-place' },
  '!upc':       { desc: '!upc [height pollMs landMs] — calibra timing salto (senza args: mostra valori)' },
  '!goto':      { desc: '!goto <x> <y> <z> — vai a una posizione' },
  '!collect':   { desc: '!collect — raccoglie oggetti a terra nel raggio di 20 blocchi' },
  '!deposit':   { desc: '!deposit — deposita items negli stack già esistenti nelle chest vicine' },
  '!come':      { desc: '!come — vieni da chi ha scritto il comando' },
  '!follow':    { desc: '!follow — seguimi finché non dai un altro comando' },
  '!farm':      { desc: '!farm — raccogli e rippianta crops maturi entro 50 blocchi da casa, ara e semina se hai semi extra' },
  '!org':       { desc: '!org — vai a casa, svuota inventario, poi organizza shulker → chest finché le shulker sono vuote' },
  '!drop':      { desc: '!drop — svuota tutto l\'inventario (tools inclusi) nel container più vicino' },
  '!compost':   { desc: '!compost — prende semi dai container e li butta nel composter più vicino' },
  '!sethome':      { desc: '!sethome — salva la posizione attuale del bot come HOME' },
  '!setcameretta': { desc: '!setcameretta — salva la posizione attuale come punto di riposo idle' },
  '!setfarm':      { desc: '!setfarm — salva la posizione attuale come punto di partenza della farm' },
}

// ── COMMAND QUEUE ─────────────────────────────────────────────────────────────
let commandQueue = []
let queueRunning = false

function parseCommands(message) {
  const tokens = message.trim().split(/\s+/)
  const cmds = []
  let current = null
  for (const token of tokens) {
    if (token.startsWith('!')) {
      if (current) cmds.push(current)
      current = { cmd: token.toLowerCase(), args: [] }
    } else if (current) {
      current.args.push(token)
    }
  }
  if (current) cmds.push(current)
  return cmds
}

async function processQueue() {
  if (queueRunning) return
  queueRunning = true
  while (commandQueue.length > 0) {
    const { username, cmd, args } = commandQueue.shift()
    log(`[queue] eseguo: ${cmd} ${args.join(' ')}`)
    try { await handleCommand(username, cmd, args) }
    catch (e) { log(`[queue err] ${cmd}: ${e.message}`); botChat(`❌ ${cmd}: ${e.message}`) }
  }
  queueRunning = false
}

bot.on('chat', (username, message) => {
  if (username === bot.username) return
  log(`[chat] ${username}: ${message}`)
  const parsed = parseCommands(message)
  if (parsed.length === 0) return

  // !stop svuota subito la coda e ferma tutto
  if (parsed.some(p => p.cmd === '!stop')) {
    commandQueue = []
    handleCommand(username, '!stop', []).catch(e => log(`[cmd error] !stop: ${e.message}`))
    return
  }

  for (const p of parsed) commandQueue.push({ username, cmd: p.cmd, args: p.args })
  if (parsed.length > 1) botChat(`📋 Coda: ${parsed.map(p => p.cmd).join(' → ')}`)

  if (!queueRunning) processQueue().catch(e => log(`queue err: ${e.message}`))
})

async function handleCommand(username, cmd, args) {
  // Blocca tutto mentre mangia, eccetto !stop e !status
  if (isEating && cmd !== '!stop' && cmd !== '!status') {
    botChat(`🍖 Sto mangiando (❤️ ${Math.floor(bot.health)}/20), aspetta...`)
    return
  }
  switch (cmd) {
    case '!help': {
      const lines = Object.values(COMMANDS).map(c => c.desc).join('\n')
      botChat(`Comandi disponibili:\n${lines}`)
      break
    }

    case '!pos': {
      botChat(`📍 ${formatPos(bot.entity.position)}`)
      break
    }

    case '!status': {
      const task = currentTask ?? 'inattivo'
      botChat(`⚙️ Stato: ${task} | Blocchi minati: ${blocksMined} | ❤️ ${Math.floor(bot.health)}/20 | 🍖 ${Math.floor(bot.food)}/20 | Sessione: ${getSessionTime()}`)
      break
    }

    case '!stop': {
      currentTask = null
      isMining = false
      if (collectInterval) { clearInterval(collectInterval); collectInterval = null }
      bot.pathfinder.stop()
      bot.clearControlStates()
      botChat('🛑 Fermo tutto.')
      await handleCommand(username, '!status', [])
      await handleCommand(username, '!inv', [])
      break
    }

    case '!mine': {
      if (currentTask === 'mining') { botChat('⛏️ Mining già in corso.'); break }
      if (args.length > 0) {
        const key = args[0].toLowerCase()
        if (!ORE_ALIASES[key]) {
          botChat(`❌ Materiale sconosciuto: ${key}\nDisponibili: ${Object.keys(ORE_ALIASES).join(', ')}`)
          break
        }
        activeOreTargets = ORE_ALIASES[key]
        botChat(`⛏️ Mino solo: ${key}`)
      } else {
        activeOreTargets = ORE_TARGETS
        botChat('⛏️ Avvio mining (tutti i minerali)...')
      }
      currentTask = 'mining'
      isMining = true
      if (!collectInterval) {
        collectInterval = setInterval(async () => {
          if (isDepositing || currentTask !== 'mining') return
          try { await collectItems() } catch (e) { log(`collectItems err: ${e.message}`) }
        }, 10000)
      }
      mineLoop().catch(e => log(`mineLoop error: ${e.message}`))
      break
    }

    case '!goto': {
      if (args[0]?.toLowerCase() === 'home') args = [HOME.x, HOME.y, HOME.z]
      const [gx, gy, gz] = args.map(Number)
      if ([gx, gy, gz].some(isNaN)) { botChat('❌ Uso: !goto <x> <y> <z> oppure !goto home'); break }
      botChat(`🧭 Vado a x:${gx} y:${gy} z:${gz}...`)
      const ok = await safeGoto(gx, gy, gz, 2, 60000)
      if (ok) botChat(`✅ Arrivato a ${formatPos(bot.entity.position)}`)
      else botChat(`❌ Non riesco ad arrivare a x:${gx} y:${gy} z:${gz}`)
      break
    }

    case '!tunnel': {
      const [length, width, height] = args.map(Number)
      if ([length, width, height].some(v => isNaN(v) || v < 1)) {
        botChat('❌ Uso: !tunnel <lunghezza> <larghezza> <altezza> (valori >= 1)')
        break
      }
      if (currentTask === 'tunnel') { botChat('⛏️ Tunnel già in corso.'); break }
      currentTask = 'tunnel'
      botChat(`⛏️ Scavo tunnel ${length}×${width}×${height}...`)
      digTunnel(length, width, height).then(() => {
        if (currentTask === 'tunnel') currentTask = null
        botChat(`✅ Tunnel completato! Blocchi minati: ${blocksMined}`)
      }).catch(e => {
        currentTask = null
        botChat(`❌ Errore tunnel: ${e.message}`)
      })
      break
    }

    case '!inv':
    case '!inventory': {
      const items = bot.inventory.items()
      if (items.length === 0) { botChat('🎒 Inventario vuoto'); break }
      const grouped = {}
      for (const item of items) {
        grouped[item.name] = (grouped[item.name] || 0) + item.count
      }
      const lines = Object.entries(grouped)
        .sort((a, b) => b[1] - a[1])
        .map(([name, count]) => `${name}: ${count}`)
        .join(', ')
      botChat(`🎒 ${lines}`)
      break
    }

    case '!home': {
      const prevTask = currentTask
      currentTask = null
      isMining = false
      isDepositing = false  // forza reset — !home ha priorità su qualsiasi deposito in corso
      bot.pathfinder.stop()
      bot.clearControlStates()
      await sleep(1500)  // aspetta che lo stop sia processato
      botChat('🏠 Vado a depositare...')
      await depositMinerals()
      botChat(`✅ Fatto. Task precedente: ${prevTask ?? 'nessuno'}`)
      break
    }

    case '!up': {
      const n = parseInt(args[0])
      if (isNaN(n) || n < 1) { botChat('❌ Uso: !up <n>'); break }
      botChat(`⬆️ Salgo di ${n} blocchi...`)
      jumpAndPlace(n).then(() => botChat(`✅ Salito a y:${Math.floor(bot.entity.position.y)}`))
      break
    }

    case '!upc': {
      if (args.length === 0) {
        botChat(`⚙️ Jump cfg — height:${jumpCfg.heightThreshold} poll:${jumpCfg.pollMs}ms land:${jumpCfg.landMs}ms`)
        break
      }
      const [h, p, l] = args.map(Number)
      if ([h, p, l].some(isNaN)) { botChat('❌ Uso: !upc <height> <pollMs> <landMs>  es: !upc 0.3 35 80'); break }
      jumpCfg.heightThreshold = h
      jumpCfg.pollMs = p
      jumpCfg.landMs = l
      botChat(`✅ Aggiornato — height:${h} poll:${p}ms land:${l}ms`)
      break
    }

    case '!deposit': {
      botChat('📦 Deposito negli stack esistenti...')
      await smartDeposit()
      botChat('✅ Deposito completato')
      break
    }

    case '!drop': {
      const getDroppable = () => bot.inventory.items().filter(i => !i.name.includes('pickaxe'))
      if (getDroppable().length === 0) { botChat('🎒 Inventario già vuoto.'); break }
      botChat('📦 Svuoto inventario nei container vicini...')
      const containers = findAllContainers(32)
      if (containers.length === 0) { botChat('⚠️ Nessun container trovato entro 32 blocchi'); break }
      containers.sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position))
      let totalDropped = 0
      for (const target of containers) {
        if (getDroppable().length === 0) break
        const reachedDrop = await safeGoto(target.position.x, target.position.y, target.position.z, 2, 15000)
        if (!reachedDrop) { log(`drop: impossibile raggiungere ${target.name} @ ${formatPos(target.position)}`); continue }
        let chestDrop
        try { chestDrop = await bot.openChest(target); await sleep(200) }
        catch (e) { log(`drop: impossibile aprire ${target.name}: ${e.message}`); continue }
        let depositedHere = 0
        for (const item of getDroppable()) {
          try { await chestDrop.deposit(item.type, null, item.count); totalDropped += item.count; depositedHere += item.count }
          catch (e) { log(`drop err ${item.name}: ${e.message}`) }
        }
        chestDrop.close()
        if (depositedHere > 0) log(`drop: ${depositedHere} oggetti in ${target.name} @ ${formatPos(target.position)}`)
      }
      const left = getDroppable()
      if (left.length > 0) botChat(`⚠️ Depositati ${totalDropped} oggetti. Rimasti in inv: ${left.map(i => i.name).join(', ')}`)
      else botChat(`✅ Depositati ${totalDropped} oggetti`)
      break
    }

    case '!collect': {
      botChat('🧲 Raccoglio oggetti a terra...')
      await collectItems()
      botChat('✅ Raccolta completata')
      break
    }

    case '!org': {
      if (currentTask === 'org') { botChat('🗂️ Organizzazione già in corso.'); break }
      botChat('🗂️ Organizzazione in corso — vado a casa...')
      organizeContainers().catch(e => { botChat(`❌ org: ${e.message}`); currentTask = null })
      break
    }

    case '!sethome': {
      const p = bot.entity.position
      HOME.x = Math.floor(p.x)
      HOME.y = Math.floor(p.y)
      HOME.z = Math.floor(p.z)
      fs.writeFileSync(HOME_FILE, JSON.stringify(HOME))
      botChat(`🏠 HOME impostata: x:${HOME.x} y:${HOME.y} z:${HOME.z}`)
      log(`🏠 HOME aggiornata: ${JSON.stringify(HOME)}`)
      break
    }

    case '!setcameretta': {
      const p = bot.entity.position
      CAMERETTA = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }
      fs.writeFileSync(CAMERETTA_FILE, JSON.stringify(CAMERETTA))
      botChat(`🛏️ Cameretta impostata: x:${CAMERETTA.x} y:${CAMERETTA.y} z:${CAMERETTA.z}`)
      log(`🛏️ Cameretta aggiornata: ${JSON.stringify(CAMERETTA)}`)
      break
    }

    case '!setfarm': {
      const p = bot.entity.position
      FARM_LOCATION = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }
      fs.writeFileSync(FARM_FILE, JSON.stringify(FARM_LOCATION))
      botChat(`🌾 Farm location impostata: x:${FARM_LOCATION.x} y:${FARM_LOCATION.y} z:${FARM_LOCATION.z}`)
      log(`🌾 Farm location aggiornata: ${JSON.stringify(FARM_LOCATION)}`)
      break
    }

    case '!follow': {
      if (currentTask === 'follow') { botChat('🚶 Sto già seguendo.'); break }
      currentTask = 'follow'
      botChat(`🚶 Ti seguo ${username}!`)
      const followTarget = username
      if (collectInterval) clearInterval(collectInterval)
      collectInterval = setInterval(() => {
        if (currentTask !== 'follow') { clearInterval(collectInterval); collectInterval = null; return }
        if (!isNavigating && !isEating) collectItems(5).catch(e => log(`follow collect err: ${e.message}`))
      }, 10000)
      followLoop(followTarget).catch(e => log(`followLoop err: ${e.message}`))
      break
    }

    case '!come': {
      const player = bot.players[username]
      if (!player || !player.entity) {
        botChat(`❌ Non riesco a vedere ${username}`)
        break
      }
      const { x, y, z } = player.entity.position
      botChat(`🧭 Vengo da ${username} a ${formatPos({ x, y, z })}...`)
      try {
        await withTimeout(bot.pathfinder.goto(new GoalNear(x, y, z, 2)), 60000)
        botChat(`✅ Arrivato da ${username}`)
      } catch (e) {
        if (e.message === 'timeout') bot.pathfinder.stop()
        botChat(`❌ Non riesco ad arrivare: ${e.message}`)
      }
      break
    }

    case '!compost': {
      botChat('🌿 Avvio compostaggio semi...')
      {
        const mcData = require('minecraft-data')(bot.version)
        const SEED_NAMES = [
          'wheat_seeds', 'beetroot_seeds', 'melon_seeds', 'pumpkin_seeds',
          'torchflower_seeds', 'pitcher_pod', 'carrot', 'potato',
          'oak_sapling', 'spruce_sapling', 'birch_sapling', 'jungle_sapling',
          'acacia_sapling', 'dark_oak_sapling', 'cherry_sapling',
          'mangrove_propagule', 'pale_oak_sapling'
        ]
        const getSeeds = () => bot.inventory.items().filter(i => SEED_NAMES.includes(i.name))

        // 0. Vai alla farm location se impostata
        const compostOrigin = FARM_LOCATION ?? HOME
        await safeGoto(compostOrigin.x, compostOrigin.y, compostOrigin.z, 5, 20000)

        // 1. Trova il composter (solo vicino alla farm)
        const composterPositions = bot.findBlocks({
          matching: (b) => b.name === 'composter',
          maxDistance: 16, count: 1
        })
        log(`🌿 Composter search: trovati ${composterPositions.length} risultati entro 16 blocchi`)
        if (composterPositions.length === 0) { botChat('❌ Nessun composter trovato entro 16 blocchi dalla farm'); return }
        const composterBlock = bot.blockAt(composterPositions[0])
        log(`🌿 Composter @ ${formatPos(composterBlock.position)}`)

        // 2. Prendi semi dai container vicini alla farm (max 16 blocchi)
        const containers = findAllContainers(16)
        containers.sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position))
        for (const cb of containers) {
          const reached = await safeGoto(cb.position.x, cb.position.y, cb.position.z, 2, 10000)
          if (!reached) continue
          let chest
          try { chest = await bot.openChest(cb); await sleep(200) } catch (e) { continue }
          const seedsInChest = chest.containerItems().filter(i => SEED_NAMES.includes(i.name))
          for (const item of seedsInChest) {
            try { await chest.withdraw(item.type, null, item.count) }
            catch (e) { log(`compost withdraw err ${item.name}: ${e.message}`) }
          }
          chest.close(); await sleep(150)
        }

        const total = getSeeds().reduce((s, i) => s + i.count, 0)
        if (total === 0) { botChat('⚠️ Nessun seme trovato nei container'); return }
        botChat(`🌿 Trovati ${total} semi, vado al composter...`)

        // 3. Vai al composter e butta i semi
        const reached = await safeGoto(composterBlock.position.x, composterBlock.position.y, composterBlock.position.z, 3, 10000)
        if (!reached) { botChat('❌ Non riesco ad arrivare al composter'); return }

        let composted = 0
        while (getSeeds().length > 0) {
          const seed = getSeeds()[0]
          await bot.equip(seed, 'hand')
          await bot.activateBlock(bot.blockAt(composterBlock.position))
          composted++
          await sleep(100)
        }
        botChat(`✅ Compostati ${composted} semi`)
      }
      break
    }

    case '!farm': {
      if (currentTask === 'farm') { botChat('🌾 Farm già in corso.'); break }
      const farmDist = args[0] ? parseInt(args[0]) : 50
      if (isNaN(farmDist) || farmDist < 1) { botChat('❌ Uso: !farm [raggio]  es: !farm 30'); break }
      currentTask = 'farm'
      botChat(`🌾 Avvio farm (raggio: ${farmDist} blocchi)...`)
      farmCrops(farmDist).then(async () => {
        if (currentTask === 'farm') currentTask = null
        botChat('✅ Farm completato! Raccolgo drop vicini...')
        try { await collectItems(10) } catch (e) { log(`farm collect err: ${e.message}`) }
        botChat('🏠 Torno a casa a depositare in barili/shulker...')
        await safeGoto(HOME.x, HOME.y, HOME.z, 3, 30000)
        await depositFarmHarvest()
      }).catch(e => {
        currentTask = null
        botChat(`❌ Errore farm: ${e.message}`)
      })
      break
    }

    default:
      botChat(`❓ Comando sconosciuto. Scrivi !help`)
  }
}

const CROPS = {
  wheat:     { maxAge: 7, seed: 'wheat_seeds' },
  carrots:   { maxAge: 7, seed: 'carrot' },
  potatoes:  { maxAge: 7, seed: 'potato' },
  beetroots: { maxAge: 3, seed: 'beetroot_seeds' },
}

async function getHoeFromChest() {
  let hoe = bot.inventory.items().find(i => i.name.includes('hoe'))
  if (hoe) return hoe
  const containers = findAllContainers(16)
  for (const cb of containers) {
    try {
      await withTimeout(
        bot.pathfinder.goto(new GoalNear(cb.position.x, cb.position.y, cb.position.z, 2)),
        10000
      )
      const chest = await bot.openChest(cb)
      await sleep(200)
      const hoeItem = chest.containerItems().find(i => i.name.includes('hoe'))
      if (hoeItem) {
        await chest.withdraw(hoeItem.type, null, 1)
        chest.close()
        log(`🔧 Presa hoe: ${hoeItem.name}`)
        return bot.inventory.items().find(i => i.name.includes('hoe'))
      }
      chest.close()
    } catch (e) {
      log(`getHoe err: ${e.message}`)
    }
  }
  return null
}

async function farmCrops(farmRadius = 50) {
  const mcData = require('minecraft-data')(bot.version)

  // 0. Prendi hoe e semi dalle chest vicine
  const needHoe = !bot.inventory.items().find(i => i.name.includes('hoe'))
  const seedNames = Object.values(CROPS).map(c => c.seed)
  const hasSomeSeed = () => bot.inventory.items().some(i => seedNames.includes(i.name))

  if (needHoe || !hasSomeSeed()) {
    botChat('🔧 Cerco hoe e semi nelle chest vicine...')
    const containers = findAllContainers(20)
    for (const cb of containers) {
      try {
        await withTimeout(
          bot.pathfinder.goto(new GoalNear(cb.position.x, cb.position.y, cb.position.z, 2)),
          10000
        )
        const chest = await bot.openChest(cb)
        await sleep(200)
        for (const item of chest.containerItems()) {
          // Prendi hoe se non ce l'abbiamo
          if (item.name.includes('hoe') && !bot.inventory.items().find(i => i.name.includes('hoe'))) {
            try { await chest.withdraw(item.type, null, 1); log(`🔧 Presa hoe: ${item.name}`) } catch (e) {}
          }
          // Prendi semi disponibili (max 64 per tipo)
          if (seedNames.includes(item.name)) {
            const have = bot.inventory.items().filter(i => i.name === item.name).reduce((s, i) => s + i.count, 0)
            const take = Math.min(item.count, 64 - have)
            if (take > 0) {
              try { await chest.withdraw(item.type, null, take); log(`🌱 Presi ${take}x ${item.name}`) } catch (e) {}
            }
          }
        }
        chest.close()
        await sleep(100)
      } catch (e) {
        log(`farm init chest err: ${e.message}`)
      }
    }
    if (!bot.inventory.items().find(i => i.name.includes('hoe'))) botChat('⚠️ Nessuna hoe trovata, procedo senza arare')
  }

  // Disabilita il dig del pathfinder: in farm non si rompono blocchi
  const mcDataF = require('minecraft-data')(bot.version)
  const farmMovements = new Movements(bot, mcDataF)
  farmMovements.canDig = false
  farmMovements.allowSprinting = true
  farmMovements.allowParkour = false  // niente salti: rovinerebbero le piante
  farmMovements.liquidCost = 1        // uscire dall'acqua è ok

  bot.pathfinder.setMovements(farmMovements)

  const farmOrigin = FARM_LOCATION ?? HOME
  try {
    // 1. Vai al punto di partenza della farm
    await withTimeout(bot.pathfinder.goto(new GoalNear(farmOrigin.x, farmOrigin.y, farmOrigin.z, 5)), 60000)
  } catch (e) {
    if (e.message === 'timeout') bot.pathfinder.stop()
  }

  // 2. Trova crop maturi entro 50 blocchi
  const matureCrops = []
  for (const [name, info] of Object.entries(CROPS)) {
    const id = mcData.blocksByName[name]?.id
    if (!id) continue
    const positions = bot.findBlocks({ matching: id, maxDistance: farmRadius, count: 256 })
    for (const pos of positions) {
      const block = bot.blockAt(pos)
      if (block && block.metadata === info.maxAge) matureCrops.push({ block, info })
    }
  }

  botChat(`🌾 ${matureCrops.length} crops maturi trovati`)

  // 2.5. Usa bone meal sulle piante non ancora mature (se disponibile)
  if (bot.inventory.items().find(i => i.name === 'bone_meal')) {
    const immatureCrops = []
    for (const [name, info] of Object.entries(CROPS)) {
      const id = mcData.blocksByName[name]?.id
      if (!id) continue
      const positions = bot.findBlocks({ matching: id, maxDistance: farmRadius, count: 256 })
      for (const pos of positions) {
        const block = bot.blockAt(pos)
        if (block && block.metadata < info.maxAge) immatureCrops.push(block)
      }
    }
    botChat(`🌿 ${immatureCrops.length} piante da concimare`)
    for (const block of immatureCrops) {
      if (currentTask !== 'farm') return
      const bm = bot.inventory.items().find(i => i.name === 'bone_meal')
      if (!bm) break

      // Avvicinati entro 2 blocchi (serve essere vicini per usare bone meal)
      if (bot.entity.position.distanceTo(block.position) > 3) {
        const reached = await safeGoto(block.position.x, block.position.y, block.position.z, 2, 8000)
        if (!reached) continue
      }

      // Rileggi il blocco (potrebbe essere già maturo)
      const fresh = bot.blockAt(block.position)
      if (!fresh || !CROPS[fresh.name] || fresh.metadata >= CROPS[fresh.name].maxAge) continue

      try {
        await bot.equip(bm, 'hand')
        await bot.lookAt(fresh.position.offset(0.5, 0.5, 0.5))
        await sleep(50)
        await bot.activateBlock(fresh)
        log(`🌿 Concimato ${fresh.name} a ${formatPos(fresh.position)}`)
        await sleep(100)
      } catch (e) {
        log(`bone meal err: ${e.message}`)
      }
    }
  }

  // 3. Raccogli e rippianta
  for (const { block, info } of matureCrops) {
    if (currentTask !== 'farm') return
    if (bot.entity.position.distanceTo(block.position) > 3) {
      const reached = await safeGoto(block.position.x, block.position.y, block.position.z, 2, 10000)
      if (!reached) continue
    }
    const fresh = bot.blockAt(block.position)
    if (!fresh || fresh.name !== block.name || fresh.metadata !== info.maxAge) continue
    try {
      await bot.dig(fresh)
      await sleep(300)
      // Rippianta
      const seed = bot.inventory.items().find(i => i.name === info.seed)
      if (seed) {
        const farmland = bot.blockAt(fresh.position.offset(0, -1, 0))
        if (farmland && farmland.name === 'farmland') {
          await bot.equip(seed, 'hand')
          await bot.placeBlock(farmland, new Vec3(0, 1, 0))
          log(`🌱 Ripiantato ${info.seed} a ${formatPos(fresh.position)}`)
        }
      }
    } catch (e) {
      log(`farm harvest err: ${e.message}`)
    }
  }

  // 4. Pianta su tutto il farmland vuoto entro 50 blocchi (raggio di semina locale: 5)
  const farmlandId = mcData.blocksByName['farmland']?.id
  if (!farmlandId) return

  const hasSeeds = () => bot.inventory.items().some(i =>
    Object.values(CROPS).some(c => c.seed === i.name)
  )

  if (hasSeeds()) {
    // Trova tutti i farmland vuoti (aria sopra, nessun crop)
    const emptyFarmland = bot.findBlocks({ matching: farmlandId, maxDistance: farmRadius, count: 512 })
      .map(pos => bot.blockAt(pos))
      .filter(b => {
        if (!b) return false
        const above = bot.blockAt(b.position.offset(0, 1, 0))
        return above && above.name === 'air'
      })

    botChat(`🌱 ${emptyFarmland.length} zone arate vuote trovate`)

    // Itera finché ha semi e farmland disponibile
    const planted = new Set()
    for (const target of emptyFarmland) {
      if (currentTask !== 'farm' || !hasSeeds()) break
      const key = blockKey(target.position)
      if (planted.has(key)) continue

      // Naviga vicino al cluster
      if (bot.entity.position.distanceTo(target.position) > 4) {
        const reached = await safeGoto(target.position.x, target.position.y, target.position.z, 3, 8000)
        if (!reached) continue
      }

      // Pianta su tutti i farmland vuoti entro 5 blocchi dalla posizione attuale
      for (const fb of emptyFarmland) {
        if (!hasSeeds()) break
        if (planted.has(blockKey(fb.position))) continue
        if (bot.entity.position.distanceTo(fb.position) > 5) continue
        const above = bot.blockAt(fb.position.offset(0, 1, 0))
        if (!above || above.name !== 'air') { planted.add(blockKey(fb.position)); continue }
        const seed = bot.inventory.items().find(i =>
          Object.values(CROPS).some(c => c.seed === i.name)
        )
        if (!seed) break
        try {
          await bot.equip(seed, 'hand')
          await bot.placeBlock(fb, new Vec3(0, 1, 0))
          planted.add(blockKey(fb.position))
          log(`🌱 Piantato ${seed.name} a ${formatPos(fb.position)}`)
        } catch (e) {
          log(`farm plant err: ${e.message}`)
          planted.add(blockKey(fb.position))
        }
      }
    }
  }

  // 5. Se rimangono semi, ara terreno adiacente al farmland esistente e pianta
  if (hasSeeds()) {
    // Controlla hoe in inventario — non navigare da nessuna parte
    const getHoe = () => bot.inventory.items().find(i => i.name.includes('hoe'))
    if (!getHoe()) { botChat('⚠️ Nessuna hoe in inventario, skip aratura'); }
    else {
      const tillable = ['dirt', 'grass_block', 'rooted_dirt']

      // Raccogli tutti i candidati upfront, ordinati per distanza attuale
      const tillSpots = []
      const farmlandPositions = bot.findBlocks({ matching: farmlandId, maxDistance: farmRadius, count: 200 })
      for (const fpos of farmlandPositions) {
        for (const [ddx, ddz] of [[1,0],[-1,0],[0,1],[0,-1]]) {
          const neighbor = bot.blockAt(new Vec3(fpos.x + ddx, fpos.y, fpos.z + ddz))
          const above    = bot.blockAt(new Vec3(fpos.x + ddx, fpos.y + 1, fpos.z + ddz))
          if (!neighbor || !above) continue
          if (!tillable.includes(neighbor.name) || above.name !== 'air') continue
          const key = blockKey(neighbor.position)
          if (!tillSpots.some(s => blockKey(s.position) === key)) tillSpots.push(neighbor)
        }
      }
      tillSpots.sort((a, b) =>
        bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position)
      )
      botChat(`🪚 ${tillSpots.length} zone da arare trovate`)

      const remaining = new Set(tillSpots.map(s => blockKey(s.position)))

      while (remaining.size > 0 && currentTask === 'farm' && !isEating && hasSeeds() && getHoe()) {
        // Scegli il blocco più vicino alla posizione attuale (greedy)
        let nearest = null
        let nearestDist = Infinity
        for (const spot of tillSpots) {
          if (!remaining.has(blockKey(spot.position))) continue
          const d = bot.entity.position.distanceTo(spot.position)
          if (d < nearestDist) { nearest = spot; nearestDist = d }
        }
        if (!nearest) break
        remaining.delete(blockKey(nearest.position))

        // Ricontrolla che il blocco sia ancora tillable
        const current = bot.blockAt(nearest.position)
        if (!current || !tillable.includes(current.name)) continue

        // Se già a portata, non usare pathfinder
        if (nearestDist > 3.5) {
          const reached = await safeGoto(nearest.position.x, nearest.position.y, nearest.position.z, 2, 8000)
          if (!reached) continue
        }

        try {
          const hoe = getHoe()
          if (!hoe) break
          await bot.equip(hoe, 'hand')
          await bot.lookAt(nearest.position.offset(0.5, 0.5, 0.5))
          await sleep(50)
          await bot.activateBlock(nearest)
          await sleep(250)

          const newFarmland = bot.blockAt(nearest.position)
          if (newFarmland && newFarmland.name === 'farmland') {
            const seed = bot.inventory.items().find(i =>
              Object.values(CROPS).some(c => c.seed === i.name)
            )
            if (seed) {
              await bot.equip(seed, 'hand')
              await bot.placeBlock(newFarmland, new Vec3(0, 1, 0))
              log(`🌱 Arato e piantato ${seed.name} a ${formatPos(nearest.position)}`)
            }
          }
        } catch (e) {
          log(`farm till err: ${e.message}`)
        }
      }
    }
  }

  // Ripristina movements normali con canDig
  const mcDataRestore = require('minecraft-data')(bot.version)
  const normalMovements = new Movements(bot, mcDataRestore)
  normalMovements.canDig = true
  normalMovements.digCost = 2
  normalMovements.allowSprinting = true
  normalMovements.allowParkour = true
  normalMovements.allowFreeMotion = true
  normalMovements.liquidCost = 100
  normalMovements.maxDropDown = 4
  bot.pathfinder.setMovements(normalMovements)
}

// Deposita items negli stack già presenti in chest/barrel.
// Tutto ciò che non trova posto finisce in una shulker box.
async function smartDeposit() {
  const mcData = require('minecraft-data')(bot.version)
  const allContainers = findAllContainers(32)
  if (allContainers.length === 0) {
    botChat('⚠️ Nessun container trovato entro 32 blocchi')
    return
  }
  allContainers.sort((a, b) =>
    bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position)
  )

  const isShulker = (b) => b.name.includes('shulker_box')
  const isChestOrBarrel = (b) => ['chest','trapped_chest','barrel'].includes(b.name)

  const chestBarrels = allContainers.filter(b => isChestOrBarrel(b))
  const shulkers     = allContainers.filter(b => isShulker(b))

  // items da depositare (no tools)
  const getDepositable = () => bot.inventory.items().filter(i => !isTool(i.name))

  // Traccia items già depositati con successo
  const deposited = new Set()
  let totalDeposited = 0

  // ── FASE 1: deposita in chest/barrel dove il tipo è già presente ──
  for (const cb of chestBarrels) {
    if (getDepositable().every(i => deposited.has(i.name))) break

    const reached = await safeGoto(cb.position.x, cb.position.y, cb.position.z, 2, 15000)
    if (!reached) continue

    let chest
    try { chest = await bot.openChest(cb); await sleep(200) }
    catch (e) { log(`deposit open err: ${e.message}`); continue }

    const chestTypes = new Set(chest.containerItems().map(i => i.name))

    for (const item of getDepositable()) {
      if (!chestTypes.has(item.name)) continue
      try {
        await chest.deposit(item.type, null, item.count)
        log(`📦 ${cb.name}: ${item.count}x ${item.name}`)
        deposited.add(item.name)
        totalDeposited += item.count
      } catch (e) { log(`deposit err ${item.name}: ${e.message}`) }
    }

    chest.close()
    await sleep(150)
  }

  // ── FASE 2: tutto il resto va nella prima shulker box disponibile ──
  const leftover = getDepositable().filter(i => !deposited.has(i.name))
  if (leftover.length === 0) {
    log(`📦 smartDeposit: ${totalDeposited} item depositati, nessun residuo`)
    return
  }

  botChat(`📦 ${leftover.length} tipi senza posto → cerco shulker box...`)

  for (const sb of shulkers) {
    if (getDepositable().every(i => deposited.has(i.name))) break

    const reached = await safeGoto(sb.position.x, sb.position.y, sb.position.z, 2, 15000)
    if (!reached) continue

    let chest
    try { chest = await bot.openChest(sb); await sleep(200) }
    catch (e) { log(`shulker open err: ${e.message}`); continue }

    for (const item of getDepositable().filter(i => !deposited.has(i.name))) {
      try {
        await chest.deposit(item.type, null, item.count)
        log(`📦 shulker: ${item.count}x ${item.name}`)
        deposited.add(item.name)
        totalDeposited += item.count
      } catch (e) { log(`shulker deposit err ${item.name}: ${e.message}`) }
    }

    chest.close()
    await sleep(150)
  }

  const stillLeft = getDepositable().filter(i => !deposited.has(i.name))
  if (stillLeft.length > 0)
    botChat(`⚠️ Non trovato posto per: ${stillLeft.map(i => i.name).join(', ')}`)

  log(`📦 smartDeposit completato: ${totalDeposited} item depositati`)
}

// ── DEPOSIT TO CHESTS ONLY (no shulker overflow) ─────────────────────────────
async function depositToChestsOnly() {
  const mcData = require('minecraft-data')(bot.version)
  const allContainers = findAllContainers(32)
  const isChestOrBarrel = b => ['chest', 'trapped_chest', 'barrel'].includes(b.name)
  const chestBarrels = allContainers.filter(isChestOrBarrel)
  chestBarrels.sort((a, b) =>
    bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position)
  )

  const getDepositable = () => bot.inventory.items().filter(i => !isTool(i.name))
  const deposited = new Set()

  // Fase 1: deposita dove il tipo è già presente
  for (const cb of chestBarrels) {
    if (getDepositable().length === 0) break
    const reached = await safeGoto(cb.position.x, cb.position.y, cb.position.z, 2, 15000)
    if (!reached) continue
    let chest
    try { chest = await bot.openChest(cb); await sleep(200) } catch (e) { continue }
    const chestTypes = new Set(chest.containerItems().map(i => i.name))
    for (const item of getDepositable()) {
      if (!chestTypes.has(item.name)) continue
      try { await chest.deposit(item.type, null, item.count); deposited.add(item.name) }
      catch (e) { log(`org deposit err ${item.name}: ${e.message}`) }
    }
    chest.close(); await sleep(150)
  }

  // Residui senza stack esistente restano in inventario → rimessi in shulker da organizeContainers
}

// ── DEPOSIT FARM: solo barili e shulker (non chest) ──────────────────────────
async function depositFarmHarvest() {
  const allContainers = findAllContainers(32)
  const isBarrel   = b => b.name === 'barrel'
  const isShulker  = b => b.name.includes('shulker_box')
  const barrels = allContainers.filter(isBarrel)
  const shulkers = allContainers.filter(isShulker)
  barrels.sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position))
  shulkers.sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position))

  const getAll = () => bot.inventory.items().filter(i => i.name !== 'air')
  const deposited = new Set()

  const depositInto = async (containers, matchExisting) => {
    for (const cb of containers) {
      if (getAll().length === 0) return
      const reached = await safeGoto(cb.position.x, cb.position.y, cb.position.z, 2, 15000)
      if (!reached) continue
      let chest
      try { chest = await bot.openChest(cb); await sleep(200) } catch (e) { continue }
      const existing = new Set(chest.containerItems().map(i => i.name))
      for (const item of getAll()) {
        if (matchExisting && !existing.has(item.name)) continue
        if (!matchExisting && deposited.has(item.name)) continue
        try { await chest.deposit(item.type, null, item.count); deposited.add(item.name) }
        catch (e) { log(`farmDeposit err ${item.name}: ${e.message}`) }
      }
      chest.close(); await sleep(150)
    }
  }

  // Fase 1: barili dove il tipo esiste già
  await depositInto(barrels, true)
  // Fase 2: barili con spazio libero
  await depositInto(barrels, false)
  // Fase 3: overflow → shulker
  await depositInto(shulkers, false)

  const left = getAll()
  if (left.length > 0) log(`⚠️ farmDeposit: rimasti in inv: ${left.map(i => i.name).join(', ')}`)
}

// ── ORGANIZZA SHULKER → CHEST ─────────────────────────────────────────────────
async function organizeContainers() {
  currentTask = 'org'
  notify('🗂️ Organizzazione — vado a casa...')

  try {
    // 1. Vai a casa
    const reached = await safeGoto(HOME.x, HOME.y, HOME.z, 3, 30000)
    if (!reached) { notify('⚠️ Non riesco ad arrivare a casa'); return }

    // 2. Svuota l'inventario del bot
    notify('📦 Svuoto il mio inventario...')
    await smartDeposit()

    // 3. Drena le shulker finché non sono vuote
    notify('🗂️ Organizzo shulker → chest...')
    const skipItems = new Set()  // item già rimessi in shulker: non riprendere
    while (currentTask === 'org') {
      const allContainers = findAllContainers(32)
      const isShulker = b => b.name.includes('shulker_box')
      const shulkers = allContainers.filter(isShulker)

      // Conta item nelle shulker (aprendole)
      let totalDrained = 0

      for (const sb of shulkers) {
        if (currentTask !== 'org') break

        const reached = await safeGoto(sb.position.x, sb.position.y, sb.position.z, 2, 15000)
        if (!reached) continue

        let shulker
        try { shulker = await bot.openChest(sb); await sleep(200) }
        catch (e) { log(`org shulker open err: ${e.message}`); continue }

        const items = shulker.containerItems()
        if (items.length === 0) { shulker.close(); continue }

        log(`🗂️ Shulker @ ${formatPos(sb.position)}: ${items.length} item`)

        for (const item of [...items]) {
          // Se inventario quasi pieno, deposita prima
          if (bot.inventory.items().filter(i => !isTool(i.name)).length >= 35) {
            shulker.close()
            await sleep(200)
            await depositToChestsOnly()
            // Riapri shulker
            const r2 = await safeGoto(sb.position.x, sb.position.y, sb.position.z, 2, 15000)
            if (!r2) break
            try { shulker = await bot.openChest(sb); await sleep(200) }
            catch (e) { log(`org reopen err: ${e.message}`); break }
          }
          try {
            await shulker.withdraw(item.type, null, item.count)
            totalDrained++
            log(`🗂️ Preso: ${item.count}x ${item.name}`)
          } catch (e) { log(`org withdraw err ${item.name}: ${e.message}`) }
        }

        shulker.close()
        await sleep(200)
      }

      // Deposita in chest dove il tipo esiste già
      await depositToChestsOnly()

      // Rimetti in shulker i residui senza stack esistente in chest
      const leftover = bot.inventory.items().filter(i => !isTool(i.name))
      if (leftover.length > 0) {
        log(`🗂️ ${leftover.length} tipi senza stack in chest → rimetto in shulker`)
        const allC = findAllContainers(32)
        const shulkersAll = allC.filter(b => b.name.includes('shulker_box'))
        shulkersAll.sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position))
        for (const sb of shulkersAll) {
          if (bot.inventory.items().filter(i => !isTool(i.name)).length === 0) break
          const r = await safeGoto(sb.position.x, sb.position.y, sb.position.z, 2, 15000)
          if (!r) continue
          let sc
          try { sc = await bot.openChest(sb); await sleep(200) } catch (e) { continue }
          for (const item of bot.inventory.items().filter(i => !isTool(i.name))) {
            try { await sc.deposit(item.type, null, item.count); log(`🗂️ Rimesso in shulker: ${item.count}x ${item.name}`) }
            catch (e) { log(`org reshulker err ${item.name}: ${e.message}`) }
          }
          sc.close(); await sleep(150)
        }
      }

      if (totalDrained === 0) {
        log('🗂️ Shulker vuote, aspetto 60s...')
        await sleep(60000)
      }
    }

    notify('🗂️ !org fermato.')
  } finally {
    if (currentTask === 'org') currentTask = null
  }
}

const HOSTILE_MOBS = new Set([
  'zombie', 'skeleton', 'spider', 'cave_spider', 'creeper', 'witch',
  'slime', 'phantom', 'drowned', 'husk', 'stray', 'pillager',
  'vindicator', 'evoker', 'ravager', 'blaze', 'ghast', 'magma_cube',
  'zombie_piglin', 'piglin_brute', 'hoglin', 'zoglin', 'enderman',
  'endermite', 'silverfish', 'guardian', 'elder_guardian', 'shulker',
  'warden', 'breeze'
])

function findNearestHostile(targetPlayer, radius = 12) {
  let nearest = null
  let nearestDist = Infinity
  for (const entity of Object.values(bot.entities)) {
    if (entity.type !== 'mob' || !HOSTILE_MOBS.has(entity.name)) continue
    // Vicino al bot O vicino al giocatore seguito
    const distBot = bot.entity.position.distanceTo(entity.position)
    const distPlayer = targetPlayer?.entity
      ? targetPlayer.entity.position.distanceTo(entity.position)
      : Infinity
    const dist = Math.min(distBot, distPlayer)
    if (dist <= radius && dist < nearestDist) {
      nearest = entity
      nearestDist = dist
    }
  }
  return nearest
}

async function fightMob(mob) {
  log(`⚔️ Attacco ${mob.name}!`)
  botChat(`⚔️ Attacco ${mob.name}!`)
  // Equip best sword or pickaxe
  const sword = bot.inventory.items().find(i =>
    ['netherite_sword','diamond_sword','iron_sword','stone_sword','wooden_sword'].includes(i.name)
  )
  if (sword) await bot.equip(sword, 'hand').catch(() => {})
  else await equipBestPickaxe().catch(() => {})

  while (mob.isValid && (mob.health ?? 1) > 0 && currentTask === 'follow' && !isEating) {
    const dist = bot.entity.position.distanceTo(mob.position)
    if (dist > 3) {
      const reached = await safeGoto(mob.position.x, mob.position.y, mob.position.z, 2, 4000)
      if (!reached) break  // mob irraggiungibile
    }
    try {
      await bot.lookAt(mob.position.offset(0, mob.height / 2, 0))
      bot.attack(mob)
    } catch (e) {
      log(`attack err: ${e.message}`)
    }
    await sleep(620)  // cooldown attacco (1.2s / 2 per sicurezza)
  }
  log(`⚔️ ${mob.name} eliminato o fuggito`)
}

async function followLoop(targetUsername) {
  while (currentTask === 'follow') {
    // Pausa se sta mangiando o se la coda sta eseguendo altri comandi
    while (isEating || queueRunning) await sleep(500)
    if (currentTask !== 'follow') break

    const player = bot.players[targetUsername]

    // Segui il giocatore
    if (!player || !player.entity) { await sleep(1000); continue }
    const { x, y, z } = player.entity.position
    if (bot.entity.position.distanceTo(player.entity.position) > 3) {
      try {
        await withTimeout(bot.pathfinder.goto(new GoalNear(x, y, z, 2)), 5000)
      } catch (e) {
        if (e.message === 'timeout') bot.pathfinder.stop()
      }
    }
    await sleep(400)
  }
}

async function digTunnel(length, width, height) {
  const startPos = bot.entity.position.clone()
  // scava nella direzione in cui il bot è girato (yaw → vettore)
  const yaw = bot.entity.yaw
  const dx = -Math.round(Math.sin(yaw))
  const dz = -Math.round(Math.cos(yaw))

  for (let l = 1; l <= length && currentTask === 'tunnel'; l++) {
    for (let w = 0; w < width; w++) {
      // vettore perpendicolare (ruota 90°)
      const px = dz * w
      const pz = -dx * w
      for (let h = 0; h < height; h++) {
        const bx = Math.floor(startPos.x) + dx * l + px
        const by = Math.floor(startPos.y) + h
        const bz = Math.floor(startPos.z) + dz * l + pz
        await digBlock({ x: bx, y: by, z: bz })
      }
    }
    // avanza di un passo dopo ogni strato
    const tx = Math.floor(startPos.x) + dx * l
    const ty = Math.floor(startPos.y)
    const tz = Math.floor(startPos.z) + dz * l
    try {
      await withTimeout(bot.pathfinder.goto(new GoalBlock(tx, ty, tz)), 8000)
    } catch (e) {
      if (e.message === 'timeout') bot.pathfinder.stop()
      bot.setControlState('forward', true)
      await sleep(500)
      bot.setControlState('forward', false)
    }
    if (l % 10 === 0) botChat(`⛏️ ${l}/${length} blocchi...`)
  }
}

// ─────────────────────────────────────────────────────────────────────────────

bot.on('entitySpawn', (entity) => {
  if (entity.name !== 'item') return
  const item = entity.metadata?.find(m => m?.itemId != null)
  if (!item) return
  const mcData = require('minecraft-data')(bot.version)
  const itemInfo = mcData.items[item.itemId]
  if (!itemInfo) return
  const pos = entity.position
  log(`🪨 Drop: ${item.itemCount ?? 1}x ${itemInfo.name} @ x:${Math.floor(pos.x)} y:${Math.floor(pos.y)} z:${Math.floor(pos.z)}`)
})

bot.on('error', err => notify(`❌ Errore: ${err.message}`))
bot.on('end', () => {
  notify(`⚠️ Bot disconnesso dopo ${getSessionTime()} | Blocchi minati: ${blocksMined}`)
  setTimeout(() => process.exit(1), 5000)
})

process.on('SIGINT', () => {
  notify(`🛑 Bot fermato manualmente | Blocchi minati: ${blocksMined} | Tempo: ${getSessionTime()}`)
  process.exit(0)
})
