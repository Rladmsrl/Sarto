// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zhengru
//
// The idle game's contract between a Sarto daemon or app and the game service: the facts a daemon
// reports about its agents' work (numbers and opaque ids only, never content), the commands a
// player sends, the state and live battle events the service streams back, and their validation.
// Imports nothing so the server runs it directly under Node's type-stripping runtime.

export const GAME_PROTOCOL_VERSION = 1

export type WorkKind = 'think' | 'scan' | 'command' | 'edit'
export const WORK_KINDS: readonly WorkKind[] = ['think', 'scan', 'command', 'edit']

export type School = 'review' | 'search' | 'rewrite' | 'orchestrate'
export const SCHOOLS: readonly School[] = ['review', 'search', 'rewrite', 'orchestrate']

export type Material = 'log' | 'index' | 'patch' | 'pipeline'
export const MATERIALS: readonly Material[] = ['log', 'index', 'patch', 'pipeline']

export type Family = 'package' | 'prompt' | 'tool'
export const FAMILIES: readonly Family[] = ['package', 'prompt', 'tool']

export type Rarity = 'common' | 'rare' | 'legendary'

export type CardRarity = 'common' | 'rare' | 'epic' | 'legendary'
export const CARD_RARITIES: readonly CardRarity[] = ['common', 'rare', 'epic', 'legendary']

export type PackId = 'core' | 'synergy' | 'econ' | 'ace'
export const PACK_IDS: readonly PackId[] = ['core', 'synergy', 'econ', 'ace']

export type CardEdition = 'none' | 'foil' | 'holo' | 'poly'

export type CardEffectKind = 'chips' | 'mult' | 'xmult' | 'copyRight' | 'retrigger' | 'mirrorBoth'

export type ArcadeStarterId = 'clone' | 'streak' | 'bank'
export const ARCADE_STARTERS: readonly ArcadeStarterId[] = ['clone', 'streak', 'bank']

export type PatchKind = 'edition' | 'rebase' | 'upgrade'
export const PATCH_KINDS: readonly PatchKind[] = ['edition', 'rebase', 'upgrade']

export const HERO_AVATAR_WIDTH = 16
export const HERO_AVATAR_HEIGHT = 22
export const HERO_AVATAR_MAX_COLORS = 16
export const HERO_AVATAR_MIN_PIXELS = 24
export const HERO_NAME_MIN = 2
export const HERO_NAME_MAX = 20

/** Modular character-creator selections, kept so the registration page restores the player's choices. */
export interface HeroAvatarPreset {
  hair: string
  hairColor: number
  accessory: string
  accessoryColor: number
  skin: number
  outfit: string
  outfitColor: number
  pants: string
  shoeColor: number
}

/** Custom 16x22 pixel-art hero rendered identically across web, macOS and iOS clients. */
export interface HeroAvatar {
  v: 1
  w: 16
  h: 22
  /** 1..16 #RRGGBB colors, indexed by hex characters 0..9a..f in `pixels`. */
  palette: string[]
  /** Fixed length 352 (16 * 22); '.' is transparent, hex char indexes `palette`. */
  pixels: string
  preset?: HeroAvatarPreset
}

export interface TokenCounts {
  input: number
  output: number
  thought: number
  cacheRead: number
  cacheWrite: number
}

export interface FactBase {
  /** Unique per fact; a repeat counts once. */
  id: string
  /** ms since the epoch, UTC. */
  at: number
  /** Per device, increasing. */
  seq: number
  /** Random per session, meaningful only inside the account. */
  sessionRef: string
  harness: string
  /** Computed on the Mac; no time zone is sent. */
  nightLocal: boolean
}

export interface WorkInterval {
  start: number
  end: number
  state: 'work' | 'waiting'
}

export interface TurnFact extends FactBase {
  type: 'turn'
  ok: boolean
  intervals: WorkInterval[]
  workSeconds: Record<WorkKind, number>
  models: { model: string; tokens: TokenCounts }[]
}

export interface TodoFact extends FactBase {
  type: 'todo'
  planRef: string
  planVersion: number
  stepIndex: number
  /** True only on the step that completes all steps of a multi-step plan (>= 2 steps). */
  planCompleted?: boolean
}

export type GameFact = TurnFact | TodoFact

export interface FactBatch {
  v: number
  batch: string
  daemonVersion: string
  facts: GameFact[]
}

export interface FactBatchResult {
  accepted: number
  duplicates: number
  rejected: { id: string; reason: string }[]
}

export type Actor = 'player' | 'agent'

export type PickPolicy =
  { kind: 'recommended' } | { kind: 'school'; value: School } | { kind: 'family'; value: Family }

export interface CommandBase {
  v: number
  actionId: string
  actor: Actor
  /** The state revision the client saw; a stale one is refused. Omit to skip the check. */
  expectedRevision?: number
}

export type Command = CommandBase &
  (
    | { type: 'equipMain'; args: { harness: string } }
    | { type: 'equipAttackVfx'; args: { vfx: string } }
    | { type: 'equipCard'; args: { cardId: string; slot: number } }
    | { type: 'unequipCard'; args: { slot: number } }
    | { type: 'swapSlots'; args: { from: number; to: number } }
    | { type: 'reorderSlots'; args: { order: (string | null)[] } }
    | { type: 'openTodoCrate'; args: Record<string, never> }
    | { type: 'pickTodoCrate'; args: { option: number; autoEquip?: boolean } }
    | { type: 'salvageCard'; args: { cardId: string } }
    | { type: 'salvageBulk'; args: { cardIds: string[] } }
    | { type: 'buyShopChip'; args: { index: number; autoEquip?: boolean } }
    | { type: 'rerollShop'; args: Record<string, never> }
    | { type: 'openPack'; args: { packId: PackId } }
    | { type: 'revealPack'; args: { index?: number; all?: boolean } }
    | { type: 'pickPackCard'; args: { index: number; autoEquip?: boolean } }
    | { type: 'dustPack'; args: Record<string, never> }
    | { type: 'claimBounty'; args: { id: string } }
    | { type: 'tune'; args: { useSnapshot?: boolean } }
    | { type: 'merge'; args: { cardIds: string[] } }
    | { type: 'craftCard'; args: { school?: School } }
    | { type: 'applyPatch'; args: { patch: PatchKind; cardId: string; school?: School } }
    | { type: 'challengeBoss'; args: Record<string, never> }
    | { type: 'retryPush'; args: Record<string, never> }
    | { type: 'castUlt'; args: { lane?: 'main' | 'run' } }
    | { type: 'setUltMode'; args: { manual: boolean } }
    | { type: 'pick'; args: { offerId: string; option: number } }
    | { type: 'setPolicy'; args: { policy: PickPolicy } }
    | { type: 'runStart'; args: { env: number; starter?: ArcadeStarterId } }
    | { type: 'runChoose'; args: { option: number } }
    | { type: 'runPick'; args: { option: number } }
    | { type: 'runBuy'; args: { item: number; perkId?: string } }
    | { type: 'runCoffee'; args: { action: 'payDebt' | 'espresso' | 'leave' } }
    | { type: 'runSkipFight'; args: Record<string, never> }
    | { type: 'runSwapSlots'; args: { from: number; to: number } }
    | { type: 'runSellSlot'; args: { slot: number } }
    | { type: 'runReroll'; args: Record<string, never> }
    | { type: 'runAdvance'; args: Record<string, never> }
    | {
        type: 'runShopAction'
        args: { action: 'buyChip' | 'sprayEdition' | 'clearDebt'; index?: number }
      }
    | { type: 'runMemory'; args: { perkId: string | null; cardDef?: string | null } }
    | { type: 'runAbandon'; args: Record<string, never> }
    | { type: 'claim'; args: Record<string, never> }
    | { type: 'devAdvance'; args: { minutes: number } }
  )

export type CommandType = Command['type']

export type AccountState = 'active' | 'inactive' | 'offline'

export interface Card {
  id: string
  school: School
  tier: number
  /** Chip archetype id; legacy chips default from `school`. */
  def?: string
  /** Intrinsic 4-tier chip rarity (`common` | `rare` | `epic` | `legendary`). */
  rarity?: CardRarity
  /** Current Codex star level (0..5) for this chip archetype. */
  codexStars?: number
  /** Coating tier: none | foil (silver +chips) | holo (neon +mult) | poly (prism xMult). */
  edition?: CardEdition
  /** Server-resolved display & scoring fields included in GameStateView. */
  name?: string
  desc?: string
  effectKind?: CardEffectKind
  effectValue?: number
  rightmostBonus?: number
  leftmostBonus?: number
  synergyScale?: number
  bountyCoins?: number
  hasteBonus?: number
  bossBonus?: number
  packRebate?: number
  /** Game Coins returned when salvaging this chip from the bench. */
  salvageValue?: number
  /** Arcade Challenge run-only metadata. */
  engineType?: 'compound' | 'bank' | 'crunch' | 'cluster'
  sellValue?: number
  cursed?: boolean
  liveStacks?: number
}

export interface TodoCrateEmpowerPreview {
  cardId: string
  cardDef?: string
  mode: 'tier' | 'edition'
  fromTier?: number
  toTier?: number
  fromEdition?: CardEdition
  toEdition?: CardEdition
  savedCoins: number
}

export interface TodoCrateChoice {
  index: number
  kind: 'card' | 'empower' | 'jackpot' | 'perk'
  card?: Card | null
  empower?: TodoCrateEmpowerPreview | null
  /** A mechanic upgrade (the same pool as the midboss picks), kept for good once picked. */
  perk?: PerkView | null
  /** Effective power the pick adds right now; 0 when its effect only shows in boss fights. */
  powerGain?: number
  coins?: number
  freeRerolls?: number
}

export interface TodoCrateOfferView {
  id: string
  choices: TodoCrateChoice[]
  /** Compute every pick of this crate grants on top of the chosen reward. */
  baseCoins?: number
}

export interface TodoCrateOpenResult {
  id: string
  openedAt: number
  compute: number
  card: Card | null
  perk?: PerkView | null
  editionUpgrade?: {
    cardId: string
    cardDef?: string
    from: CardEdition
    to: CardEdition
  } | null
}

export interface TodoCrateView {
  progress: number
  target: number
  pending: number
  lastOpen?: TodoCrateOpenResult | null
  offer?: TodoCrateOfferView | null
}

export interface IdleVaultView {
  compute: number
  xp: number
  bonusChips: number
  minutes: number
  capMinutes: number
  full: boolean
  overdrive: boolean
  coinsPerHour: number
}

export interface MainShopOfferView {
  index: number
  card: Card
  price: number
  sold: boolean
}

export interface MainShopView {
  items: MainShopOfferView[]
  rerollCost: number
  freeRerolls: number
}

export interface PackOfferView {
  id: PackId
  price: number
  /** Rarity probabilities in whole percent summing to 100. */
  rates: Record<CardRarity, number>
  /** Minimum rarity guaranteed on slot 3 (`rare` or `epic`). */
  slot3MinRarity: CardRarity
  /** Share of same-rarity rolls weighted toward this pack's theme UP pool (0..100). */
  themeUpPercent: number
  minTier: number
  maxTier: number
  discoveredUpCount: number
  totalUpCount: number
  /** Chance in percent (1 decimal) that the next pack of this kind holds at least one legendary. */
  legendaryPackChance?: number
}

export interface PendingPackSlotView {
  index: number
  revealed: boolean
  /** Aura glow shown on the sealed card back before flip (may disguise 1 tier lower for breakthrough drama). */
  previewAura: CardRarity
  /** Sent only after `revealed === true` so unflipped mystery cards never leak over the wire. */
  rarity?: CardRarity
  breakthrough?: boolean
  card?: Card
  shardGain?: number
  wasNew?: boolean
  starUps?: number
  newStars?: number
  newShards?: number
  shardsNeeded?: number
  /** Server-computed exact power previews once revealed. */
  equipDelta?: number
  mergeToTier?: number
  mergeDelta?: number
}

export interface PendingPackView {
  id: string
  packId: PackId
  isPity: boolean
  rebateCoins: number
  slots: PendingPackSlotView[]
}

export interface PackShopView {
  packs: PackOfferView[]
  /**
   * Ace Packs opened since the last legendary (0..acePityTarget-1); a natural legendary resets it,
   * and the Ace Pack opened at acePityTarget-1 is guaranteed one.
   */
  acePity: number
  acePityTarget: number
  /** Highest salvage value of any single chip obtainable this chapter (< cheapest pack price). */
  maxChapterSalvage: number
  pendingPack?: PendingPackView | null
}

export interface CodexRarityProgressView {
  rarity: CardRarity
  discovered: number
  total: number
  mastered: boolean
  /** Multiplicative bonus granted when all chips of this rarity are discovered (e.g. 0.04..0.08). */
  setBonus: number
  /** Additive bonus per star of this rarity (e.g. 0.010..0.020). */
  starBonus: number
}

export interface CodexEntryView {
  /** Equals `def` when discovered; opaque placeholder when undiscovered so unowned chip ids never leak. */
  id: string
  packId: PackId
  rarity: CardRarity
  discovered: boolean
  stars: number
  shards: number
  shardsNeeded: number
  /** Present only when `discovered === true`. */
  def?: string
  school?: School
  name?: string
  desc?: string
}

export interface CodexView {
  discoveredCount: number
  totalCards: number
  totalStars: number
  maxStars: number
  starMultiplier: number
  rarityProgress: CodexRarityProgressView[]
  entries: CodexEntryView[]
}

export interface DailyBountyView {
  id: string
  progress: number
  target: number
  rewardCoins: number
  rewardRerolls?: number
  claimed: boolean
}

export interface BuildHandView {
  id:
    | 'empty'
    | 'high'
    | 'pair'
    | 'two-stack'
    | 'two-pair'
    | 'flush'
    | 'straight'
    | 'four-flush'
    | 'full-house'
    | 'grand-straight'
    | 'five-flush'
  name: string
  desc: string
  chips: number
  mult: number
}

export interface ScoringStep {
  slot: number
  copySlot?: number | null
  cardId: string
  /** Structured source for client i18n formatting. */
  source?: 'card' | 'blueprint' | 'retrigger' | 'mirror' | 'edition' | 'empty'
  edition?: CardEdition
  kind: 'chips' | 'mult' | 'xmult'
  /** Numeric delta or multiplier applied in this step. */
  value?: number
  label: string
  chips: number
  mult: number
  big?: boolean
}

export interface PerkView {
  id: string
  name: string
  desc: string
  school: School
  family: Family
  rarity: Rarity
}

export interface OfferView {
  id: string
  at: number
  options: PerkView[]
  recommended: number
  /** When the policy decides if nobody picks. */
  autoAt: number
}

export interface SetView {
  key: School | Family
  axis: 'school' | 'family'
  name: string
  desc: string
  count: number
  active: boolean
}

export interface WeaponView {
  harness: string
  minutes: number
  todayMinutes: number
  level: number
  /** Minutes the current level takes, and how many of them remain. */
  levelMinutes: number
  nextLevelMinutes: number
}

export interface PowerBreakdown {
  base: number
  proficiency: number
  cards: number
  variety: number
  synergyMode?: 'variety' | 'specialization' | 'none'
  agents: number
  /** Base power with proficiency, cards, variety and agents. */
  total: number
  /** What the build is worth in battle, upgrades included; shown as the hero's combat power. */
  effective: number
  /** Balatro scoring engine: Chips x Mult = total (evaluated left-to-right across equipped slots). */
  startChips?: number
  startMult?: number
  chips?: number
  mult?: number
  codexMultiplier?: number
  relicMultiplier?: number
  /** Weapon tuning's share of `total`: 1 at +0, up to `tuning.maxMultiplier`, set by the service. */
  tuningMultiplier?: number
  hand?: BuildHandView
  steps?: ScoringStep[]
}

export interface StageView {
  chapter: number
  stage: number
  kills: number
  killsNeeded: number
  /** Recommended effective power for the current stage (or Boss at stage 10). */
  required: number
  /** Recommended effective power for this chapter's Boss (stage 10). */
  bossRequired?: number
  /** True when a push monster on this stage timed out in combat and the hero is auto-farming the prior stage. */
  stuck: boolean
  /** Remaining HP percent (1..100) on the push monster when it timed out, present while `stuck` is true. */
  timeoutHpPct?: number
  bossReady: boolean
  bossDefeated: boolean
}

export interface ReportView {
  from: number
  to: number
  xp: number
  compute: number
  bonusXp: number
  kills: number
  stagesCleared: number
  drops: string[]
  picks: string[]
  minutesByState: Record<AccountState, number>
  /** Real banked Idle Vault payout credited on claim. */
  vaultCompute?: number
  vaultXp?: number
  vaultMinutes?: number
  leveledUpFrom?: number
  leveledUpTo?: number
  claimedCards?: Card[]
}

export interface BattleView {
  monster: {
    name: string
    hp: number
    maxHp: number
    elite: boolean
    push: boolean
    startedAt?: number
    deadline?: number
  } | null
  boss: {
    name?: string
    hp: number
    maxHp: number
    phase: string
    startedAt: number
    enrageAt: number
  } | null
  ult: number
  ultMax: number
  ultManual: boolean
}

export interface BossResult {
  won: boolean
  power: number
  required: number
  durationMs: number
  bossHp: number
  damageDealt: number
  perfect: number
  advice: string[]
}

/** The latest weapon tuning attempt, kept until the next one. */
export interface TuningLastRoll {
  rollNo: number
  /** ms since the epoch. */
  at: number
  fromLevel: number
  fromStars: number
  /** Level and lit stars after the roll. */
  level: number
  stars: number
  success: boolean
  usedSnapshot: boolean
  /** Pity made the attempt certain. */
  guaranteed: boolean
}

/** A counted Todo clear of the day that pays extra sparks and snapshots. */
export interface TuningMilestone {
  clears: number
  sparks: number
  snapshots: number
}

/** Account-wide weapon tuning, +0..+20, fed by Todo clears and boss wins and rolled on the server. */
export interface TuningView {
  /** 0..maxLevel. */
  level: number
  maxLevel: number
  /** Lit stars at this level; 0 when starsRequired is 0. */
  stars: number
  /** Stars a level needs before it rises: 3 at +15..+19, else 0. */
  starsRequired: number
  sparks: number
  snapshots: number
  /** Sparks the next attempt costs; 0 at max. */
  cost: number
  /** Success percent of the next attempt without a snapshot; 100 when guaranteed. */
  rate: number
  /** Success percent with a snapshot; equals `rate` when a snapshot cannot help. */
  rateWithSnapshot: number
  /** Whether a snapshot would help the next attempt, whether or not one is held. */
  snapshotUsable: boolean
  /** Failures at this level since its last success, and the count that makes the next certain. */
  pity: number
  pityTarget: number
  /** Power multiplier now, lit stars included. */
  multiplier: number
  /** Multiplier after the next success (a star or a level); equals `multiplier` at max. */
  nextMultiplier: number
  /** The multiplier at maxLevel; the service sets it, so clients never hard-code it. */
  maxMultiplier: number
  /** Counted Todo clears today, the same count as `today.todoRewards`. */
  todayClears: number
  /** Sparks Todo clears paid today. */
  todaySparks: number
  /** The next milestone clear today, or null once all are reached. */
  nextMilestone?: TuningMilestone | null
  lastRoll?: TuningLastRoll | null
}

export interface GameStateView {
  v: number
  revision: number
  serverNow: number
  hero: {
    name: string
    /** 4-digit BattleTag discriminator (e.g. "4821") guaranteeing unique (name, tag) pairs. */
    tag?: string
    /** False until the player completes character registration (nickname + pixel avatar). */
    registered?: boolean
    /** Player-designed 16x22 pixel hero sprite; null/undefined falls back to the default hero. */
    avatar?: HeroAvatar | null
    level: number
    version: string
    xp: number
    xpNext: number
    compute: number
  }
  account: {
    state: AccountState
    online: boolean
    lastActivityAt: number | null
    activeUntil: number | null
    offlineSince: number | null
    offlineCapAt: number | null
  }
  power: PowerBreakdown
  main: string | null
  slots: (Card | null)[]
  slotCount: number
  cards: Card[]
  materials: Record<Material, number>
  weapons: WeaponView[]
  stage: StageView
  perks: PerkView[]
  sets: SetView[]
  offers: OfferView[]
  policy: PickPolicy
  battle: BattleView
  lastBoss: BossResult | null
  hackathon: HackathonView
  today: { todoRewards: number; todoCap: number }
  todoCrate?: TodoCrateView
  tuning?: TuningView
  vault?: IdleVaultView
  shop?: MainShopView
  packShop?: PackShopView
  codex?: CodexView
  bounties?: DailyBountyView[]
  craftCost?: { random: number; targeted: number }
  patchCost?: { edition: number; rebase: number; upgrade: number }
  mergeCost?: { computePerTier: number; materialPerTier: number; maxTier: number }
  titles?: string[]
  /** Zero-stat cosmetic unlocks earned from completing full Todo plans. */
  cosmetics?: {
    plansCompleted: number
    attackVfx: string
    unlockedAttackVfx: string[]
  }
  watermark: number
  pendingReport: ReportView
  flagged: boolean
}

/** One thing that happened in a battle, at its game time. */
export type NodeKind = 'fight' | 'elite' | 'market' | 'coffee' | 'boss'

export interface CurseView {
  id: string
  name: string
  desc: string
}

export interface RunRewardView {
  id: string
  /** Upgrades to choose from; a cursed deal carries the curse it costs. */
  options: (PerkView & { curse?: CurseView })[]
  skipCredits: number
}

export interface MarketItemView {
  kind: 'perk' | 'remove'
  perk?: PerkView
  price: number
  sold: boolean
}

export interface RunShopChipView {
  card: Card
  price: number
  sold: boolean
  cursed?: boolean
  synergy?: string | null
}

export interface RunPaydayView {
  round: number
  bounty: number
  speedBonus: number
  interest: number
  total: number
}

export interface RunResultView {
  won: boolean
  nodesCleared: number
  compute: number
  materials: Record<Material, number>
  card: Card | null
  dailyFactor: number
  curseBonus: number
  memoryChoices: PerkView[]
  /** Arcade Challenge mode extras. */
  memoryCardChoices?: Card[]
  peakPower?: number
  kills?: number
  vouchersLeft?: number
}

export interface RunView {
  env: number
  envName: string
  leg: number
  legs: number
  step: number
  steps: number
  status: 'choosing' | 'fighting' | 'reward' | 'market' | 'coffee' | 'payday' | 'ended'
  node: NodeKind | null
  paths: NodeKind[]
  credits: number
  perks: PerkView[]
  curses: CurseView[]
  sets: SetView[]
  power: number
  reward: RunRewardView | null
  market: MarketItemView[]
  espresso: boolean
  fight: { remaining: number; total: number; deadline: number; startedAt: number } | null
  boss: { hp: number; maxHp: number; phase: string; enrageAt: number; name: string } | null
  result: RunResultView | null
  startedAt: number
  expiresAt: number
  /** Arcade 5-slot Challenge mode fields (present when mode === 'arcade'). */
  mode?: 'classic' | 'arcade'
  starter?: ArcadeStarterId
  round?: number
  roundsTotal?: number
  slots?: (Card | null)[]
  startChips?: number
  startMult?: number
  chips?: number
  mult?: number
  hand?: BuildHandView
  scoringSteps?: ScoringStep[]
  kills?: number
  interestNext?: number
  payday?: RunPaydayView | null
  rerollCost?: number
  shopChips?: RunShopChipView[]
  hasDebt?: boolean
  peakPower?: number
}

export interface HackathonView {
  envs: { name: string; unlocked: boolean }[]
  runsToday: number
  fullRuns: number
  memory: PerkView | null
  memoryCard?: Card | null
  run: RunView | null
}

export interface BattleEvent {
  at: number
  kind:
    | 'spawn'
    | 'hit'
    | 'tool'
    | 'double'
    | 'ult'
    | 'kill'
    | 'stageClear'
    | 'offer'
    | 'pick'
    | 'bossStart'
    | 'bossPhase'
    | 'bossEnd'
    | 'miss'
    | 'waveStart'
    | 'waveEnd'
    | 'todoDrop'
  damage?: number
  crit?: boolean
  perfect?: boolean
  hp?: number
  maxHp?: number
  monster?: string
  elite?: boolean
  push?: boolean
  startedAt?: number
  deadline?: number
  /** Which battle: the mainline or a Hackathon run. */
  lane?: 'main' | 'run'
  /** The ultimate's charge after this event. */
  ult?: number
  text?: string
  result?: BossResult
}

export type CommandResult =
  | { ok: true; state: GameStateView; report?: ReportView; note?: string }
  | { ok: false; error: string; state?: GameStateView }

/**
 * `POST /v1/merge/preview` answers the effective power before and after merging three cards,
 * refilled slots included, without changing the account.
 */
export type MergePreviewResult =
  { ok: true; before: number; after: number } | { ok: false; error: string }

export type LeaderboardPeriod = 'day' | 'week' | 'month'
export const LEADERBOARD_PERIODS: readonly LeaderboardPeriod[] = ['day', 'week', 'month']

export type LeaderboardMetric = 'tokens' | 'cache' | 'thought' | 'active' | 'fleet'
export const LEADERBOARD_METRICS: readonly LeaderboardMetric[] = [
  'tokens',
  'cache',
  'thought',
  'active',
  'fleet',
]

export const LEADERBOARD_DEFAULT_LIMIT = 50
export const LEADERBOARD_MIN_LIMIT = 1
export const LEADERBOARD_MAX_LIMIT = 100
export const LEADERBOARD_VISIBILITY_MAX_BYTES = 1024

export interface LeaderboardFleetItem {
  harness: string
  level: number
  minutes: number
  periodActive?: boolean
}

export interface LeaderboardTokens {
  total: number
  input: number
  output: number
  thought: number
  cacheRead: number
  cacheWrite: number
}

export interface LeaderboardHero {
  name: string
  tag: string | null
  avatar: HeroAvatar | null
  level: number
  version: string
  chapter: number
  stage: number
  overdrive: boolean
  online: boolean
}

export interface LeaderboardEntry {
  rank: number
  /** Opaque per-account leaderboard identifier (never the raw account id). */
  id: string
  isMe: boolean
  hidden?: boolean
  hero: LeaderboardHero
  tokens: LeaderboardTokens
  cacheHitRate: number | null
  cacheQualified: boolean
  activeMinutes: number
  turns: number
  okRate: number | null
  sessions: number
  mainHarness: string | null
  fleet: LeaderboardFleetItem[]
  workMix: Record<WorkKind, number>
  topModels: { model: string; tokens: number }[]
  plansCompleted: number
}

export interface LeaderboardSummary {
  totalPlayers: number
  activePlayers: number
  overdrivePlayers: number
  totalTokens: number
  avgCacheHitRate: number | null
  totalActiveMinutes: number
}

export interface LeaderboardSelf {
  registered: boolean
  flagged: boolean
  hidden: boolean
  rank: number | null
  entry: LeaderboardEntry | null
}

/** `GET /v1/leaderboard` response. */
export interface LeaderboardResponse {
  period: LeaderboardPeriod
  metric: LeaderboardMetric
  generatedAt: number
  cacheMinTokens: number
  summary: LeaderboardSummary
  entries: LeaderboardEntry[]
  me: LeaderboardSelf
}

/** `POST /v1/leaderboard/visibility` request body. */
export interface LeaderboardVisibilityRequest {
  hidden: boolean
}

/** `POST /v1/leaderboard/visibility` success response. */
export interface LeaderboardVisibilityResult {
  ok: true
  hidden: boolean
}

/** Frames the server sends on the stream. */
export type ServerFrame =
  | { type: 'hello'; v: number; role: 'daemon' | 'viewer'; state: GameStateView }
  | { type: 'state'; state: GameStateView }
  | { type: 'battle'; events: BattleEvent[] }
  | { type: 'notice'; key: string; text: string }
  | { type: 'factsResult'; batch: string; result: FactBatchResult }
  | { type: 'commandResult'; actionId: string; result: CommandResult }
  | { type: 'error'; error: string }

/** Frames a client sends on the stream. */
export type ClientFrame =
  { type: 'facts'; batch: FactBatch } | { type: 'command'; command: Command } | { type: 'ping' }

const MAX_ID = 128
const MAX_HARNESS = 64
const MAX_MODEL = 200
const MAX_INTERVALS = 500
const MAX_MODELS = 32
const MAX_FACTS = 500

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isId(value: unknown, max = MAX_ID): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/** The fact's shape alone; the rules decide whether it counts. */
export function parseFact(raw: unknown): GameFact | string {
  if (!isObj(raw)) return 'not an object'
  const { id, at, seq, sessionRef, harness, nightLocal, type } = raw
  if (!isId(id)) return 'bad id'
  if (!isTime(at)) return 'bad at'
  if (!isCount(seq)) return 'bad seq'
  if (!isId(sessionRef)) return 'bad sessionRef'
  if (!isId(harness, MAX_HARNESS)) return 'bad harness'
  if (typeof nightLocal !== 'boolean') return 'bad nightLocal'
  const base = { id, at, seq, sessionRef, harness, nightLocal }
  if (type === 'todo') {
    const { planRef, planVersion, stepIndex, planCompleted } = raw
    if (!isId(planRef)) return 'bad planRef'
    if (!isCount(planVersion)) return 'bad planVersion'
    if (!isCount(stepIndex) || stepIndex > 10_000) return 'bad stepIndex'
    if (planCompleted !== undefined && typeof planCompleted !== 'boolean') {
      return 'bad planCompleted'
    }
    return {
      ...base,
      type,
      planRef,
      planVersion,
      stepIndex,
      ...(planCompleted ? { planCompleted: true } : {}),
    }
  }
  if (type !== 'turn') return 'bad type'
  const { ok, intervals, workSeconds, models } = raw
  if (typeof ok !== 'boolean') return 'bad ok'
  if (!Array.isArray(intervals) || intervals.length === 0 || intervals.length > MAX_INTERVALS) {
    return 'bad intervals'
  }
  const parsedIntervals: WorkInterval[] = []
  for (const item of intervals) {
    if (!isObj(item)) return 'bad interval'
    const { start, end, state } = item
    if (!isTime(start) || !isTime(end) || end <= start) return 'bad interval'
    if (state !== 'work' && state !== 'waiting') return 'bad interval state'
    parsedIntervals.push({ start, end, state })
  }
  if (!isObj(workSeconds)) return 'bad workSeconds'
  const parsedWork = {} as Record<WorkKind, number>
  for (const kind of WORK_KINDS) {
    const seconds = workSeconds[kind]
    if (!isCount(seconds)) return 'bad workSeconds'
    parsedWork[kind] = seconds
  }
  if (!Array.isArray(models) || models.length > MAX_MODELS) return 'bad models'
  const parsedModels: TurnFact['models'] = []
  for (const item of models) {
    if (!isObj(item) || !isId(item.model, MAX_MODEL) || !isObj(item.tokens)) return 'bad model'
    const t = item.tokens
    if (
      !isCount(t.input) ||
      !isCount(t.output) ||
      !isCount(t.thought) ||
      !isCount(t.cacheRead) ||
      !isCount(t.cacheWrite)
    ) {
      return 'bad tokens'
    }
    parsedModels.push({
      model: item.model,
      tokens: {
        input: t.input,
        output: t.output,
        thought: t.thought,
        cacheRead: t.cacheRead,
        cacheWrite: t.cacheWrite,
      },
    })
  }
  return {
    ...base,
    type,
    ok,
    intervals: parsedIntervals,
    workSeconds: parsedWork,
    models: parsedModels,
  }
}

export function parseBatch(raw: unknown): FactBatch | string {
  if (!isObj(raw)) return 'not an object'
  if (raw.v !== GAME_PROTOCOL_VERSION) return 'unsupported version'
  if (!isId(raw.batch)) return 'bad batch'
  if (!isId(raw.daemonVersion, 64)) return 'bad daemonVersion'
  if (!Array.isArray(raw.facts) || raw.facts.length > MAX_FACTS) return 'bad facts'
  return {
    v: raw.v,
    batch: raw.batch,
    daemonVersion: raw.daemonVersion,
    facts: raw.facts as GameFact[],
  }
}

/** The body of `POST /v1/merge/preview`: the three card ids `merge` would take. */
export function parseMergePreview(raw: unknown): string[] | string {
  if (typeof raw !== 'object' || raw === null) return 'bad body'
  const ids = (raw as { cardIds?: unknown }).cardIds
  if (
    !Array.isArray(ids) ||
    ids.length !== 3 ||
    !ids.every((id) => isId(id)) ||
    new Set(ids).size !== 3
  ) {
    return 'bad cardIds'
  }
  return ids as string[]
}

export function parseCommand(raw: unknown): Command | string {
  if (!isObj(raw)) return 'not an object'
  if (raw.v !== GAME_PROTOCOL_VERSION) return 'unsupported version'
  if (!isId(raw.actionId)) return 'bad actionId'
  if (raw.actor !== 'player' && raw.actor !== 'agent') return 'bad actor'
  if (raw.expectedRevision !== undefined && !isCount(raw.expectedRevision)) {
    return 'bad expectedRevision'
  }
  if (raw.args !== undefined && !isObj(raw.args)) return 'bad args'
  const args = isObj(raw.args) ? raw.args : {}
  const base = {
    v: raw.v,
    actionId: raw.actionId,
    actor: raw.actor,
    ...(raw.expectedRevision === undefined ? {} : { expectedRevision: raw.expectedRevision }),
  } as CommandBase
  switch (raw.type) {
    case 'equipMain':
      if (!isId(args.harness, MAX_HARNESS)) return 'bad harness'
      return { ...base, type: 'equipMain', args: { harness: args.harness } }
    case 'equipAttackVfx':
      if (!isId(args.vfx, MAX_HARNESS)) return 'bad vfx'
      return { ...base, type: 'equipAttackVfx', args: { vfx: args.vfx } }
    case 'equipCard':
      if (!isId(args.cardId) || !isCount(args.slot) || args.slot > 8) return 'bad args'
      return { ...base, type: 'equipCard', args: { cardId: args.cardId, slot: args.slot } }
    case 'unequipCard':
      if (!isCount(args.slot) || args.slot > 8) return 'bad args'
      return { ...base, type: 'unequipCard', args: { slot: args.slot } }
    case 'swapSlots':
      if (!isCount(args.from) || args.from > 8 || !isCount(args.to) || args.to > 8) {
        return 'bad args'
      }
      return { ...base, type: 'swapSlots', args: { from: args.from, to: args.to } }
    case 'reorderSlots': {
      const order = args.order
      if (
        !Array.isArray(order) ||
        order.length === 0 ||
        order.length > 8 ||
        !order.every((id) => id === null || isId(id))
      ) {
        return 'bad order'
      }
      const seenIds = new Set<string>()
      for (const id of order) {
        if (id === null) continue
        if (seenIds.has(id)) return 'bad order'
        seenIds.add(id)
      }
      return { ...base, type: 'reorderSlots', args: { order: order as (string | null)[] } }
    }
    case 'openTodoCrate':
      return { ...base, type: 'openTodoCrate', args: {} }
    case 'pickTodoCrate': {
      if (!isCount(args.option) || args.option > 2) return 'bad option'
      if (args.autoEquip !== undefined && typeof args.autoEquip !== 'boolean')
        return 'bad autoEquip'
      return {
        ...base,
        type: 'pickTodoCrate',
        args:
          args.autoEquip === undefined
            ? { option: args.option }
            : { option: args.option, autoEquip: args.autoEquip },
      }
    }
    case 'salvageCard':
      if (!isId(args.cardId)) return 'bad cardId'
      return { ...base, type: 'salvageCard', args: { cardId: args.cardId } }
    case 'salvageBulk': {
      const ids = args.cardIds
      if (
        !Array.isArray(ids) ||
        ids.length === 0 ||
        ids.length > 64 ||
        !ids.every((id) => isId(id))
      ) {
        return 'bad cardIds'
      }
      return { ...base, type: 'salvageBulk', args: { cardIds: ids as string[] } }
    }
    case 'buyShopChip': {
      if (!isCount(args.index) || args.index > 5) return 'bad index'
      if (args.autoEquip !== undefined && typeof args.autoEquip !== 'boolean')
        return 'bad autoEquip'
      return {
        ...base,
        type: 'buyShopChip',
        args:
          args.autoEquip === undefined
            ? { index: args.index }
            : { index: args.index, autoEquip: args.autoEquip },
      }
    }
    case 'rerollShop':
      return { ...base, type: 'rerollShop', args: {} }
    case 'openPack': {
      if (!PACK_IDS.includes(args.packId as PackId)) return 'bad packId'
      return { ...base, type: 'openPack', args: { packId: args.packId as PackId } }
    }
    case 'revealPack': {
      if (args.all !== undefined && typeof args.all !== 'boolean') return 'bad all'
      if (args.index !== undefined && (!isCount(args.index) || args.index > 2)) return 'bad index'
      if (args.all !== true && args.index === undefined) return 'bad args'
      return {
        ...base,
        type: 'revealPack',
        args: args.all === true ? { all: true } : { index: args.index as number },
      }
    }
    case 'pickPackCard': {
      if (!isCount(args.index) || args.index > 2) return 'bad index'
      if (args.autoEquip !== undefined && typeof args.autoEquip !== 'boolean')
        return 'bad autoEquip'
      return {
        ...base,
        type: 'pickPackCard',
        args:
          args.autoEquip === undefined
            ? { index: args.index }
            : { index: args.index, autoEquip: args.autoEquip },
      }
    }
    case 'dustPack':
      return { ...base, type: 'dustPack', args: {} }
    case 'claimBounty':
      if (!isId(args.id, 64)) return 'bad id'
      return { ...base, type: 'claimBounty', args: { id: args.id } }
    case 'tune':
      if (args.useSnapshot !== undefined && typeof args.useSnapshot !== 'boolean') {
        return 'bad useSnapshot'
      }
      return {
        ...base,
        type: 'tune',
        args: args.useSnapshot === undefined ? {} : { useSnapshot: args.useSnapshot },
      }
    case 'merge': {
      const ids = args.cardIds
      if (
        !Array.isArray(ids) ||
        ids.length !== 3 ||
        !ids.every((id) => isId(id)) ||
        new Set(ids).size !== 3
      ) {
        return 'bad cardIds'
      }
      return { ...base, type: 'merge', args: { cardIds: ids as string[] } }
    }
    case 'craftCard': {
      if (args.school !== undefined && !SCHOOLS.includes(args.school as School)) {
        return 'bad school'
      }
      return {
        ...base,
        type: 'craftCard',
        args: args.school === undefined ? {} : { school: args.school as School },
      }
    }
    case 'applyPatch': {
      if (!PATCH_KINDS.includes(args.patch as PatchKind) || !isId(args.cardId)) return 'bad args'
      if (args.school !== undefined && !SCHOOLS.includes(args.school as School)) {
        return 'bad school'
      }
      return {
        ...base,
        type: 'applyPatch',
        args: {
          patch: args.patch as PatchKind,
          cardId: args.cardId,
          ...(args.school === undefined ? {} : { school: args.school as School }),
        },
      }
    }
    case 'challengeBoss':
      return { ...base, type: 'challengeBoss', args: {} }
    case 'retryPush':
      return { ...base, type: 'retryPush', args: {} }
    case 'castUlt':
      if (args.lane !== undefined && args.lane !== 'main' && args.lane !== 'run') {
        return 'bad lane'
      }
      return {
        ...base,
        type: 'castUlt',
        args: args.lane === undefined ? {} : { lane: args.lane },
      }
    case 'setUltMode':
      if (typeof args.manual !== 'boolean') return 'bad manual'
      return { ...base, type: 'setUltMode', args: { manual: args.manual } }
    case 'pick':
      if (!isId(args.offerId) || !isCount(args.option) || args.option > 8) return 'bad args'
      return { ...base, type: 'pick', args: { offerId: args.offerId, option: args.option } }
    case 'runStart': {
      if (!isCount(args.env) || args.env > 8) return 'bad env'
      if (
        args.starter !== undefined &&
        !ARCADE_STARTERS.includes(args.starter as ArcadeStarterId)
      ) {
        return 'bad starter'
      }
      return {
        ...base,
        type: 'runStart',
        args:
          args.starter === undefined
            ? { env: args.env }
            : { env: args.env, starter: args.starter as ArcadeStarterId },
      }
    }
    case 'runChoose':
    case 'runPick':
      if (!isCount(args.option) || args.option > 8) return 'bad option'
      return { ...base, type: raw.type, args: { option: args.option } }
    case 'runBuy':
      if (!isCount(args.item) || args.item > 8) return 'bad item'
      if (args.perkId !== undefined && !isId(args.perkId, 64)) return 'bad perkId'
      return {
        ...base,
        type: 'runBuy',
        args:
          args.perkId === undefined
            ? { item: args.item }
            : { item: args.item, perkId: args.perkId },
      }
    case 'runCoffee':
      if (args.action !== 'payDebt' && args.action !== 'espresso' && args.action !== 'leave') {
        return 'bad action'
      }
      return { ...base, type: 'runCoffee', args: { action: args.action } }
    case 'runSkipFight':
      return { ...base, type: 'runSkipFight', args: {} }
    case 'runSwapSlots':
      if (!isCount(args.from) || args.from > 8 || !isCount(args.to) || args.to > 8) {
        return 'bad args'
      }
      return { ...base, type: 'runSwapSlots', args: { from: args.from, to: args.to } }
    case 'runSellSlot':
      if (!isCount(args.slot) || args.slot > 8) return 'bad slot'
      return { ...base, type: 'runSellSlot', args: { slot: args.slot } }
    case 'runReroll':
      return { ...base, type: 'runReroll', args: {} }
    case 'runAdvance':
      return { ...base, type: 'runAdvance', args: {} }
    case 'runShopAction': {
      const act = args.action
      if (act !== 'buyChip' && act !== 'sprayEdition' && act !== 'clearDebt') return 'bad action'
      if (act === 'buyChip' && (!isCount(args.index) || args.index > 8)) return 'bad index'
      if (args.index !== undefined && (!isCount(args.index) || args.index > 8)) return 'bad index'
      return {
        ...base,
        type: 'runShopAction',
        args: args.index === undefined ? { action: act } : { action: act, index: args.index },
      }
    }
    case 'runMemory':
      if (args.perkId !== null && args.perkId !== undefined && !isId(args.perkId, 64)) {
        return 'bad perkId'
      }
      if (args.cardDef !== null && args.cardDef !== undefined && !isId(args.cardDef, 64)) {
        return 'bad cardDef'
      }
      return {
        ...base,
        type: 'runMemory',
        args: {
          perkId: (args.perkId ?? null) as string | null,
          ...(args.cardDef === undefined ? {} : { cardDef: args.cardDef as string | null }),
        },
      }
    case 'runAbandon':
      return { ...base, type: 'runAbandon', args: {} }
    case 'setPolicy': {
      const policy = parsePolicy(args.policy)
      if (!policy) return 'bad policy'
      return { ...base, type: 'setPolicy', args: { policy } }
    }
    case 'claim':
      return { ...base, type: 'claim', args: {} }
    case 'devAdvance':
      if (!isCount(args.minutes) || args.minutes > 7 * 24 * 60) return 'bad minutes'
      return { ...base, type: 'devAdvance', args: { minutes: args.minutes } }
    default:
      return 'bad type'
  }
}

function parsePolicy(raw: unknown): PickPolicy | null {
  if (!isObj(raw)) return null
  if (raw.kind === 'recommended') return { kind: 'recommended' }
  if (raw.kind === 'school' && SCHOOLS.includes(raw.value as School)) {
    return { kind: 'school', value: raw.value as School }
  }
  if (raw.kind === 'family' && FAMILIES.includes(raw.value as Family)) {
    return { kind: 'family', value: raw.value as Family }
  }
  return null
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/
const PRESET_KEY_RE = /^[a-zA-Z0-9_-]{1,24}$/

export function parseLeaderboardPeriod(raw: unknown): LeaderboardPeriod {
  if (raw === 'day' || raw === 'week' || raw === 'month') return raw
  return 'week'
}

export function parseLeaderboardMetric(raw: unknown): LeaderboardMetric {
  if (
    raw === 'tokens' ||
    raw === 'cache' ||
    raw === 'thought' ||
    raw === 'active' ||
    raw === 'fleet'
  ) {
    return raw
  }
  return 'tokens'
}

export function parseLeaderboardLimit(raw: unknown): number {
  const parsed =
    typeof raw === 'number' ? raw : typeof raw === 'string' ? Number.parseInt(raw, 10) : Number.NaN
  if (!Number.isFinite(parsed)) return LEADERBOARD_DEFAULT_LIMIT
  return Math.max(LEADERBOARD_MIN_LIMIT, Math.min(LEADERBOARD_MAX_LIMIT, Math.floor(parsed)))
}

/** Validates the body of `POST /v1/leaderboard/visibility`. */
export function parseLeaderboardVisibility(raw: unknown): LeaderboardVisibilityRequest | string {
  if (!isObj(raw) || typeof raw.hidden !== 'boolean') return 'hidden boolean required'
  return { hidden: raw.hidden }
}

/**
 * Validates and normalizes a hero nickname (2..20 chars, no `#` so `Name#1234` stays unambiguous,
 * no control characters or angle brackets). Returns the cleaned nickname or an error object.
 */
export function parseHeroNickname(raw: unknown): string | { error: string } {
  if (typeof raw !== 'string') return { error: 'bad name' }
  const normalized = raw.normalize('NFC')
  for (const ch of normalized) {
    const code = ch.codePointAt(0) ?? 0
    const isInvisibleOrBidi =
      (code >= 0x0080 && code <= 0x009f) ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x206f) ||
      (code >= 0xe0000 && code <= 0xe007f) ||
      code === 0x115f ||
      code === 0x1160 ||
      code === 0x2800 ||
      code === 0x3164 ||
      code === 0xfeff ||
      code === 0xffa0
    if (code < 0x20 || code === 0x7f || isInvisibleOrBidi) return { error: 'bad name chars' }
  }
  const cleaned = normalized.trim().replace(/\s+/g, ' ')
  const len = Array.from(cleaned).length
  if (len < HERO_NAME_MIN || len > HERO_NAME_MAX) return { error: 'name length' }
  if (cleaned.includes('#') || cleaned.includes('<') || cleaned.includes('>')) {
    return { error: 'bad name chars' }
  }
  return cleaned
}

/** Validates a custom 16x22 pixel-art hero avatar payload. Returns the normalized object or an error string. */
export function parseHeroAvatar(raw: unknown): HeroAvatar | string {
  if (!isObj(raw)) return 'not an object'
  if (raw.v !== 1) return 'bad avatar version'
  if (raw.w !== HERO_AVATAR_WIDTH || raw.h !== HERO_AVATAR_HEIGHT) return 'bad avatar size'
  if (
    !Array.isArray(raw.palette) ||
    raw.palette.length === 0 ||
    raw.palette.length > HERO_AVATAR_MAX_COLORS
  ) {
    return 'bad palette'
  }
  const palette: string[] = []
  for (const item of raw.palette) {
    if (typeof item !== 'string' || !HEX_COLOR_RE.test(item)) return 'bad palette color'
    palette.push(item.toLowerCase())
  }
  const expectedLen = HERO_AVATAR_WIDTH * HERO_AVATAR_HEIGHT
  if (typeof raw.pixels !== 'string' || raw.pixels.length !== expectedLen) return 'bad pixels'
  const pixels = raw.pixels.toLowerCase()
  let filled = 0
  for (let i = 0; i < pixels.length; i += 1) {
    const ch = pixels[i]!
    if (ch === '.') continue
    const idx = Number.parseInt(ch, 16)
    if (!Number.isInteger(idx) || idx < 0 || idx >= palette.length || ch.length !== 1) {
      return 'bad pixel index'
    }
    filled += 1
  }
  if (filled < HERO_AVATAR_MIN_PIXELS) return 'avatar too empty'

  let preset: HeroAvatarPreset | undefined
  if (raw.preset !== undefined) {
    if (!isObj(raw.preset)) return 'bad preset'
    const p = raw.preset
    if (
      typeof p.hair !== 'string' ||
      !PRESET_KEY_RE.test(p.hair) ||
      typeof p.accessory !== 'string' ||
      !PRESET_KEY_RE.test(p.accessory) ||
      typeof p.outfit !== 'string' ||
      !PRESET_KEY_RE.test(p.outfit) ||
      typeof p.pants !== 'string' ||
      !PRESET_KEY_RE.test(p.pants) ||
      !isCount(p.hairColor) ||
      p.hairColor > 32 ||
      !isCount(p.accessoryColor) ||
      p.accessoryColor > 32 ||
      !isCount(p.skin) ||
      p.skin > 32 ||
      !isCount(p.outfitColor) ||
      p.outfitColor > 32 ||
      !isCount(p.shoeColor) ||
      p.shoeColor > 32
    ) {
      return 'bad preset'
    }
    preset = {
      hair: p.hair,
      hairColor: p.hairColor,
      accessory: p.accessory,
      accessoryColor: p.accessoryColor,
      skin: p.skin,
      outfit: p.outfit,
      outfitColor: p.outfitColor,
      pants: p.pants,
      shoeColor: p.shoeColor,
    }
  }
  return {
    v: 1,
    w: HERO_AVATAR_WIDTH,
    h: HERO_AVATAR_HEIGHT,
    palette,
    pixels,
    ...(preset ? { preset } : {}),
  }
}
