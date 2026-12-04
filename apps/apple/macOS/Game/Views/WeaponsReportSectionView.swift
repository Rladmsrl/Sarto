import PrismDesign
import SartoProtocol
import SwiftUI

/// Dedicated Wingmen & Cosmetics tab (`.looks`) of the Pixel Arcade deck:
/// 1. Agent Wingmen switcher + compact Achievement Showcase strip (jumping to full Achievement Handbook)
/// 2. Cosmetic Workshop with live pixel preview stage + 3 tabs clearly separated from Weapon Tuning:
///    - Attack Barrage VFX (12 distinct projectile/impact styles)
///    - Arena Stage Themes (6 pixel-art battle worlds)
///    - Hero Avatar Skins (8 16x22 pixel hero outfits)
struct WeaponsReportSectionView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let store: GameStore
    let state: GameStateInfo
    let harnessName: (String) -> String
    let onOpenAchievements: () -> Void

    private enum WorkshopTab: String, CaseIterable, Identifiable {
        case vfx
        case themes
        case heroSkins

        var id: String { rawValue }
    }

    @State private var workshopTab: WorkshopTab = .vfx
    @State private var previewVfx: String? = nil
    @State private var previewTheme: GameArenaThemeId? = nil
    @State private var previewHeroSkin: GameHeroSkinId? = nil

    private var cosmeticStore: GameCosmeticStore { GameCosmeticStore.shared }

    var body: some View {
        let achievements = GameCosmeticsCatalog.buildAchievements(state: state, l10n: l10n)
        let showcase = cosmeticStore.showcaseBadges(from: achievements)
        let earnedCount = achievements.filter(\.earned).count

        VStack(alignment: .leading, spacing: 12) {
            wingmenCard(showcase: showcase, earnedCount: earnedCount, totalCount: achievements.count)
            cosmeticWorkshopCard
        }
    }

    // MARK: - Wingmen Roster & Achievement Showcase Strip

    private func wingmenCard(
        showcase: [GameAchievementEntry],
        earnedCount: Int,
        totalCount: Int
    ) -> some View {
        GameSectionCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 6) {
                    Image(systemName: "person.2.wave.2.fill")
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(tokens.prismIris)
                    Text(l10n.tr("game.weapons.title"))
                        .font(.system(size: 13, weight: .bold))
                        .foregroundStyle(tokens.foreground)
                    Spacer()
                }

                Text(l10n.tr("game.weapons.fairnessHint"))
                    .font(.system(size: 11))
                    .foregroundStyle(tokens.mutedForeground)

                if state.weapons.isEmpty {
                    Text(l10n.tr("game.weapons.empty"))
                        .font(.system(size: 11.5))
                        .foregroundStyle(tokens.mutedForeground)
                        .padding(.vertical, 6)
                } else {
                    VStack(spacing: 7) {
                        ForEach(state.weapons) { w in
                            let isMain: Bool = {
                                if let a = GameSpriteAtlas.canonicalHarness(state.mainWeapon),
                                   let b = GameSpriteAtlas.canonicalHarness(w.harness)
                                {
                                    return a == b
                                }
                                return state.mainWeapon == w.harness
                            }()
                            let highestMark = GameTuning.highestMark(for: w.harness, in: state)
                            HStack(spacing: 10) {
                                GameSpriteBadge(harness: w.harness, boxSize: 28)
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 5) {
                                        Text(l10n.tr("game.weapons.level", harnessName(w.harness), "\(w.level)"))
                                            .font(.system(size: 12, weight: .semibold))
                                            .foregroundStyle(tokens.foreground)
                                        switch highestMark {
                                        case .ascended:
                                            markTag(
                                                l10n.tr("game.tuning.mark.ascended"),
                                                accent: tokens.prismAmber,
                                                ink: tokens.prismAmberInk
                                            )
                                        case .master:
                                            markTag(l10n.tr("game.tuning.mark.master"), accent: tokens.prismIris)
                                        case .adept:
                                            markTag(l10n.tr("game.tuning.mark.adept"), accent: tokens.prismCobalt)
                                        case nil:
                                            EmptyView()
                                        }
                                    }
                                    Text(l10n.tr("game.weapons.minutes", "\(w.minutes)", "\(w.todayMinutes)"))
                                        .font(.system(size: 10.5))
                                        .foregroundStyle(tokens.mutedForeground)
                                        .monospacedDigit()
                                }
                                Spacer()
                                if isMain {
                                    Text(l10n.tr("game.weapons.equipped"))
                                        .font(.system(size: 10.5, weight: .semibold))
                                        .foregroundStyle(tokens.success)
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 4)
                                } else {
                                    GameActionButton(
                                        title: l10n.tr("game.weapons.equip"),
                                        prominent: false,
                                        disabled: store.busy
                                    ) {
                                        Task { await store.send("equipMain", args: ["harness": .string(w.harness)]) }
                                    }
                                }
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                            .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(tokens.surface2))
                            .overlay(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .strokeBorder(isMain ? tokens.success.opacity(0.42) : tokens.borderEtched, lineWidth: 0.9)
                            )
                        }
                    }
                }

                // Compact Achievement Handbook Showcase Strip (replaces raw badge pill pile)
                Divider()
                    .background(tokens.borderEtched)
                    .padding(.top, 2)

                HStack(alignment: .center, spacing: 10) {
                    HStack(spacing: 6) {
                        Image(systemName: "trophy.fill")
                            .font(.system(size: 11.5, weight: .bold))
                            .foregroundStyle(tokens.prismAmberInk)
                        Text(l10n.tr("game.ach.stripTitle"))
                            .font(.system(size: 11.5, weight: .bold))
                            .foregroundStyle(tokens.foreground)
                        Text("\(earnedCount)/\(totalCount)")
                            .font(.system(size: 10, weight: .bold, design: .monospaced))
                            .monospacedDigit()
                            .foregroundStyle(tokens.prismAmberInk)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(Capsule().fill(tokens.prismAmber.opacity(0.14)))
                    }

                    Spacer(minLength: 6)

                    Button(action: onOpenAchievements) {
                        HStack(spacing: 4) {
                            Text(l10n.tr("game.ach.openHandbook"))
                                .font(.system(size: 10.5, weight: .semibold))
                            Image(systemName: "chevron.right")
                                .font(.system(size: 9, weight: .bold))
                        }
                        .foregroundStyle(tokens.prismCobalt)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(Capsule().fill(tokens.prismCobalt.opacity(0.12)))
                    }
                    .buttonStyle(GamePressableButtonStyle())
                }

                if !showcase.isEmpty {
                    HStack(spacing: 8) {
                        ForEach(showcase) { badge in
                            let tint = GameFormatting.achievementRarityColor(badge.rarity, tokens: tokens)
                            Button(action: onOpenAchievements) {
                                HStack(spacing: 7) {
                                    AchievementMedalEmblem(entry: badge, size: 24)
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(badge.title)
                                            .font(.system(size: 10.5, weight: .bold))
                                            .foregroundStyle(tokens.foreground)
                                            .lineLimit(1)
                                        Text(GameFormatting.achievementRarityLabel(badge.rarity, l10n: l10n))
                                            .font(.system(size: 9, weight: .semibold))
                                            .foregroundStyle(tint)
                                    }
                                    Spacer(minLength: 0)
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 6)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(tokens.surface2))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .strokeBorder(tint.opacity(0.30), lineWidth: 0.85)
                                )
                            }
                            .buttonStyle(GamePressableButtonStyle())
                        }
                    }
                }
            }
        }
    }

    // MARK: - Cosmetic Workshop (12 VFX + 6 Arena Themes + 8 Hero Skins)

    private var cosmeticWorkshopCard: some View {
        let snappy = PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)
        let equippedVfx = cosmeticStore.effectiveAttackVfx(for: state)
        let shownVfx = previewVfx ?? equippedVfx
        let shownTheme = previewTheme ?? cosmeticStore.effectiveArenaTheme
        let shownHero = previewHeroSkin ?? cosmeticStore.effectiveHeroSkin
        let isPreviewingOther = previewVfx != nil || previewTheme != nil || previewHeroSkin != nil

        let unlockedVfxCount = GameCosmeticsCatalog.attackVfx.filter {
            GameCosmeticsCatalog.isVfxUnlocked($0, state: state)
        }.count
        let unlockedThemesCount = GameCosmeticsCatalog.arenaThemes.filter { $0.isUnlocked(state: state) }.count
        let unlockedHeroesCount = GameCosmeticsCatalog.heroSkins.filter { $0.isUnlocked(state: state) }.count

        return GameSectionCard {
            VStack(alignment: .leading, spacing: 11) {
                HStack(spacing: 6) {
                    Image(systemName: "wand.and.stars")
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(tokens.prismIris)
                    Text(l10n.tr("game.cosmetic.workshopTitle"))
                        .font(.system(size: 13, weight: .bold))
                        .foregroundStyle(tokens.foreground)
                    Spacer()
                    Text(l10n.tr("game.vfx.plansCount", "\(state.cosmetics.plansCompleted)"))
                        .font(.system(size: 10.5, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(tokens.prismIris)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2.5)
                        .background(Capsule().fill(tokens.prismIris.opacity(0.14)))
                }

                // Clear conceptual boundary vs Weapon Tuning
                Text(l10n.tr("game.cosmetic.workshopSubtitle"))
                    .font(.system(size: 11))
                    .foregroundStyle(tokens.mutedForeground)
                    .fixedSize(horizontal: false, vertical: true)

                // Live Pixel Preview Stage (dark backdrop, zero weapon tuning aura so visuals stay distinct)
                CosmeticLivePreviewStage(
                    weaponHarness: state.mainWeapon,
                    serverAvatar: state.heroAvatar,
                    attackVfx: shownVfx,
                    arenaTheme: shownTheme,
                    heroSkin: shownHero,
                    isPreviewOverride: isPreviewingOther,
                    onResetPreview: {
                        withAnimation(snappy) {
                            previewVfx = nil
                            previewTheme = nil
                            previewHeroSkin = nil
                        }
                    }
                )

                // 3-way Workshop Category Tabs
                HStack(spacing: 6) {
                    workshopTabButton(
                        tab: .vfx,
                        symbol: "sparkles",
                        title: l10n.tr("game.cosmetic.tab.vfx"),
                        count: "\(unlockedVfxCount)/\(GameCosmeticsCatalog.attackVfx.count)"
                    )
                    workshopTabButton(
                        tab: .themes,
                        symbol: "photo.artframe",
                        title: l10n.tr("game.cosmetic.tab.themes"),
                        count: "\(unlockedThemesCount)/\(GameCosmeticsCatalog.arenaThemes.count)"
                    )
                    workshopTabButton(
                        tab: .heroSkins,
                        symbol: "figure.stand",
                        title: l10n.tr("game.cosmetic.tab.heroSkins"),
                        count: "\(unlockedHeroesCount)/\(GameCosmeticsCatalog.heroSkins.count)"
                    )
                }

                switch workshopTab {
                case .vfx:
                    attackVfxGrid(equippedVfx: equippedVfx, shownVfx: shownVfx)
                case .themes:
                    arenaThemesGrid(shownTheme: shownTheme)
                case .heroSkins:
                    heroSkinsGrid(shownHero: shownHero)
                }
            }
        }
    }

    private func workshopTabButton(tab: WorkshopTab, symbol: String, title: String, count: String) -> some View {
        let active = workshopTab == tab
        let snappy = PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)
        return Button {
            withAnimation(snappy) { workshopTab = tab }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: symbol)
                    .font(.system(size: 10.5, weight: .bold))
                Text(title)
                    .font(.system(size: 11, weight: active ? .bold : .medium))
                Text(count)
                    .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                    .monospacedDigit()
                    .opacity(active ? 0.9 : 0.72)
            }
            .foregroundStyle(active ? GameInk.onSolid(tokens) : tokens.secondaryForeground)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(active ? tokens.prismCobalt : tokens.surface2)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(active ? Color.clear : tokens.borderEtched, lineWidth: 0.75)
            )
        }
        .buttonStyle(GamePressableButtonStyle())
    }

    // MARK: - Sub-tab 1: 12 Attack Barrage VFX

    private func attackVfxGrid(equippedVfx: String, shownVfx: String) -> some View {
        let cols = [
            GridItem(.flexible(), spacing: 8),
            GridItem(.flexible(), spacing: 8),
        ]
        return LazyVGrid(columns: cols, spacing: 8) {
            ForEach(GameCosmeticsCatalog.attackVfx) { item in
                let isUnlocked = GameCosmeticsCatalog.isVfxUnlocked(item, state: state)
                let isEquipped = equippedVfx == item.id
                let isPreviewing = shownVfx == item.id && previewVfx == item.id
                let accent = GameFormatting.attackVfxAccent(item.id, tokens: tokens)
                let swatches = GameFormatting.attackVfxSwatches(item.id, tokens: tokens)

                HStack(spacing: 9) {
                    // Palette emblem
                    ZStack {
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .fill(accent.opacity(isUnlocked ? 0.16 : 0.08))
                        Image(systemName: item.symbol)
                            .font(.system(size: 12, weight: .bold))
                            .foregroundStyle(isUnlocked ? accent : tokens.mutedForeground)
                    }
                    .frame(width: 30, height: 30)
                    .overlay(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .strokeBorder(accent.opacity(isUnlocked ? 0.38 : 0.18), lineWidth: 0.85)
                    )

                    VStack(alignment: .leading, spacing: 2.5) {
                        HStack(spacing: 5) {
                            Text(GameFormatting.attackVfxName(item.id, l10n: l10n))
                                .font(.system(size: 11.5, weight: .bold))
                                .foregroundStyle(isUnlocked ? tokens.foreground : tokens.mutedForeground)
                                .lineLimit(1)
                            HStack(spacing: 2.5) {
                                ForEach(Array(swatches.enumerated()), id: \.offset) { _, color in
                                    Circle()
                                        .fill(color.opacity(isUnlocked ? 1 : 0.45))
                                        .frame(width: 5, height: 5)
                                }
                            }
                        }

                        Text(
                            isUnlocked
                                ? GameFormatting.attackVfxDesc(item.id, l10n: l10n)
                                : l10n.tr("game.vfx.unlockAt", "\(item.requiredPlans)")
                        )
                        .font(.system(size: 10))
                        .foregroundStyle(tokens.mutedForeground)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                    }

                    Spacer(minLength: 4)

                    if isEquipped {
                        Text(l10n.tr("game.vfx.equipped"))
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(tokens.success)
                    } else if isUnlocked {
                        GameActionButton(
                            title: l10n.tr("game.vfx.equip"),
                            prominent: false,
                            disabled: store.busy
                        ) {
                            previewVfx = nil
                            Task { await store.equipAttackVfx(item) }
                        }
                    } else {
                        Button {
                            previewVfx = (previewVfx == item.id) ? nil : item.id
                        } label: {
                            HStack(spacing: 3) {
                                Image(systemName: isPreviewing ? "eye.fill" : "lock.fill")
                                    .font(.system(size: 9, weight: .bold))
                                Text(l10n.tr(isPreviewing ? "game.cosmetic.previewing" : "game.cosmetic.tryPreview"))
                                    .font(.system(size: 9.5, weight: .semibold))
                            }
                            .foregroundStyle(isPreviewing ? tokens.prismIris : tokens.mutedForeground)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 4)
                            .background(Capsule().fill(isPreviewing ? tokens.prismIris.opacity(0.14) : tokens.surface3.opacity(0.75)))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(isUnlocked ? tokens.surface2 : tokens.surface2.opacity(0.60))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .strokeBorder(
                            isEquipped
                                ? tokens.success.opacity(0.45)
                                : (isPreviewing ? tokens.prismIris.opacity(0.55) : tokens.borderEtched),
                            lineWidth: (isEquipped || isPreviewing) ? 1.1 : 0.8
                        )
                )
                .contentShape(Rectangle())
                .onTapGesture {
                    previewVfx = (item.id == equippedVfx) ? nil : item.id
                }
            }
        }
    }

    // MARK: - Sub-tab 2: 6 Arena Stage Themes

    private func arenaThemesGrid(shownTheme: GameArenaThemeId) -> some View {
        let cols = [
            GridItem(.flexible(), spacing: 8),
            GridItem(.flexible(), spacing: 8),
        ]
        return LazyVGrid(columns: cols, spacing: 8) {
            ForEach(GameCosmeticsCatalog.arenaThemes) { item in
                arenaThemeCard(item: item, shownTheme: shownTheme)
            }
        }
    }

    private func arenaThemeCard(item: GameArenaThemeEntry, shownTheme: GameArenaThemeId) -> some View {
        let isUnlocked = item.isUnlocked(state: state)
        let isEquipped = cosmeticStore.effectiveArenaTheme == item.theme
        let isPreviewing = shownTheme == item.theme && previewTheme == item.theme
        let accent = GameFormatting.arenaThemeAccent(item.theme, tokens: tokens)
        let darkTokens = PrismTokens.resolved(palette: tokens.palette.darkCounterpart, accent: tokens.accentMode)
        let borderColor: Color = isEquipped
            ? tokens.success.opacity(0.45)
            : (isPreviewing ? tokens.prismIris.opacity(0.55) : tokens.borderEtched)

        return HStack(spacing: 10) {
            ZStack {
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(darkTokens.surface2)
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(
                        LinearGradient(
                            colors: [accent.opacity(0.32), .clear],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                    )
                Image(systemName: item.symbol)
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(isUnlocked ? accent : darkTokens.mutedForeground)
            }
            .frame(width: 40, height: 32)
            .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .strokeBorder(accent.opacity(isUnlocked ? 0.5 : 0.2), lineWidth: 0.9)
            )

            VStack(alignment: .leading, spacing: 2.5) {
                Text(GameFormatting.arenaThemeName(item.theme, l10n: l10n))
                    .font(.system(size: 11.5, weight: .bold))
                    .foregroundStyle(isUnlocked ? tokens.foreground : tokens.mutedForeground)
                    .lineLimit(1)
                Text(
                    isUnlocked
                        ? GameFormatting.arenaThemeDesc(item.theme, l10n: l10n)
                        : item.unlockLabel(l10n: l10n)
                )
                .font(.system(size: 10))
                .foregroundStyle(tokens.mutedForeground)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
            }

            Spacer(minLength: 4)

            if isEquipped {
                Text(l10n.tr("game.vfx.equipped"))
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(tokens.success)
            } else if isUnlocked {
                GameActionButton(
                    title: l10n.tr("game.vfx.equip"),
                    prominent: false,
                    disabled: false
                ) {
                    previewTheme = nil
                    cosmeticStore.arenaTheme = item.theme
                    store.applyCosmeticRefresh()
                }
            } else {
                Button {
                    previewTheme = (previewTheme == item.theme) ? nil : item.theme
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: isPreviewing ? "eye.fill" : "lock.fill")
                            .font(.system(size: 9, weight: .bold))
                        Text(l10n.tr(isPreviewing ? "game.cosmetic.previewing" : "game.cosmetic.tryPreview"))
                            .font(.system(size: 9.5, weight: .semibold))
                    }
                    .foregroundStyle(isPreviewing ? tokens.prismIris : tokens.mutedForeground)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 4)
                    .background(Capsule().fill(isPreviewing ? tokens.prismIris.opacity(0.14) : tokens.surface3.opacity(0.75)))
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(isUnlocked ? tokens.surface2 : tokens.surface2.opacity(0.60))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .strokeBorder(borderColor, lineWidth: (isEquipped || isPreviewing) ? 1.1 : 0.8)
        )
        .contentShape(Rectangle())
        .onTapGesture {
            previewTheme = (item.theme == cosmeticStore.effectiveArenaTheme) ? nil : item.theme
        }
    }

    // MARK: - Sub-tab 3: 8 Pixel Hero Avatar Skins

    private func heroSkinsGrid(shownHero: GameHeroSkinId) -> some View {
        let cols = [
            GridItem(.flexible(), spacing: 8),
            GridItem(.flexible(), spacing: 8),
        ]
        return LazyVGrid(columns: cols, spacing: 8) {
            ForEach(GameCosmeticsCatalog.heroSkins) { item in
                let isUnlocked = item.isUnlocked(state: state)
                let isEquipped = cosmeticStore.effectiveHeroSkin == item.skin
                let isPreviewing = shownHero == item.skin && previewHeroSkin == item.skin

                HStack(spacing: 10) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(tokens.surface3.opacity(0.75))
                        GameHeroSpriteView(
                            avatar: state.heroAvatar,
                            boxSize: 32,
                            overrideSkin: item.skin
                        )
                        .saturation(isUnlocked ? 1.0 : 0.25)
                        .opacity(isUnlocked ? 1.0 : 0.72)
                    }
                    .frame(width: 40, height: 40)
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(isEquipped ? tokens.success.opacity(0.45) : tokens.borderEtched, lineWidth: 0.85)
                    )

                    VStack(alignment: .leading, spacing: 2.5) {
                        Text(GameFormatting.heroSkinName(item.skin, l10n: l10n))
                            .font(.system(size: 11.5, weight: .bold))
                            .foregroundStyle(isUnlocked ? tokens.foreground : tokens.mutedForeground)
                            .lineLimit(1)
                        Text(
                            isUnlocked
                                ? GameFormatting.heroSkinDesc(item.skin, l10n: l10n)
                                : item.unlockLabel(l10n: l10n)
                        )
                        .font(.system(size: 10))
                        .foregroundStyle(tokens.mutedForeground)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                    }

                    Spacer(minLength: 4)

                    if isEquipped {
                        Text(l10n.tr("game.vfx.equipped"))
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(tokens.success)
                    } else if isUnlocked {
                        GameActionButton(
                            title: l10n.tr("game.vfx.equip"),
                            prominent: false,
                            disabled: false
                        ) {
                            previewHeroSkin = nil
                            cosmeticStore.heroSkin = item.skin
                            store.applyCosmeticRefresh()
                        }
                    } else {
                        Button {
                            previewHeroSkin = (previewHeroSkin == item.skin) ? nil : item.skin
                        } label: {
                            HStack(spacing: 3) {
                                Image(systemName: isPreviewing ? "eye.fill" : "lock.fill")
                                    .font(.system(size: 9, weight: .bold))
                                Text(l10n.tr(isPreviewing ? "game.cosmetic.previewing" : "game.cosmetic.tryPreview"))
                                    .font(.system(size: 9.5, weight: .semibold))
                            }
                            .foregroundStyle(isPreviewing ? tokens.prismIris : tokens.mutedForeground)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 4)
                            .background(Capsule().fill(isPreviewing ? tokens.prismIris.opacity(0.14) : tokens.surface3.opacity(0.75)))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(isUnlocked ? tokens.surface2 : tokens.surface2.opacity(0.60))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .strokeBorder(
                            isEquipped
                                ? tokens.success.opacity(0.45)
                                : (isPreviewing ? tokens.prismIris.opacity(0.55) : tokens.borderEtched),
                            lineWidth: (isEquipped || isPreviewing) ? 1.1 : 0.8
                        )
                )
                .contentShape(Rectangle())
                .onTapGesture {
                    previewHeroSkin = (item.skin == cosmeticStore.effectiveHeroSkin) ? nil : item.skin
                }
            }
        }
    }

    private func markTag(_ text: String, accent: Color, ink: Color? = nil) -> some View {
        Text(text)
            .font(.system(size: 9.5, weight: .semibold))
            .foregroundStyle(ink ?? accent)
            .padding(.horizontal, 6)
            .padding(.vertical, 1.5)
            .background(Capsule().fill(accent.opacity(0.14)))
    }
}

// MARK: - Live Pixel Cosmetic Preview Stage

/// Lightweight standalone preview stage driven by `PrismEnergyPolicy` (strictly 0 FPS when still).
/// Intentionally keeps `tuningTier = 0` so players clearly see Attack Barrage VFX, Arena Theme,
/// and Hero Skin independently from Weapon Tuning's aura and finisher effects.
private final class CosmeticPreviewDriver {
    var display: GameStore.Display

    init() {
        var d = GameStore.Display()
        d.target = GameTarget(name: "dummy", hp: 9999, maxHp: 9999, elite: false, push: false)
        d.scene.target = d.target
        d.scene.tuningTier = 0
        d.scene.combatHeat = 3.5
        self.display = d
    }

    func step(
        to now: Date,
        weaponHarness: String?,
        attackVfx: String,
        still: Bool
    ) -> GameStore.Display {
        display.scene.syncWeapon(weaponHarness)
        if display.scene.activeAttackVfx != attackVfx {
            display.scene.barrageBolts.removeAll()
            display.scene.syncAttackVfx(attackVfx)
            display.scene.barrageCarry = 0.85
        }
        display.scene.tuningTier = 0
        display.scene.combatHeat = 3.5
        if display.scene.target == nil {
            let dummy = GameTarget(name: "dummy", hp: 9999, maxHp: 9999, elite: false, push: false)
            display.target = dummy
            display.scene.target = dummy
        }
        display.scene.step(to: now, still: still)
        return display
    }
}

private struct CosmeticLivePreviewStage: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let weaponHarness: String?
    let serverAvatar: GameHeroAvatar?
    let attackVfx: String
    let arenaTheme: GameArenaThemeId
    let heroSkin: GameHeroSkinId
    let isPreviewOverride: Bool
    let onResetPreview: () -> Void

    @State private var driver = CosmeticPreviewDriver()
    @State private var onScreen = false

    var body: some View {
        let stageTokens = PrismTokens.resolved(palette: tokens.palette.darkCounterpart, accent: tokens.accentMode)
        let conditions = PrismEnergyMonitor.shared.conditions
        let tierCap = motionTier == .subtle ? 24 : 36
        let fps = PrismEnergyPolicy.capped(
            PrismEnergyPolicy.framesPerSecond(
                for: conditions.isConstrained ? .streaming : .interactive,
                surface: .widget,
                displayMaxFPS: 60,
                conditions: conditions
            ),
            requestedFPS: tierCap
        )
        let still = !onScreen || reduceMotion || motionTier == .off || fps <= 0
        let resolvedHero = GameCosmeticStore.shared.resolvedHeroAvatar(
            serverAvatar: serverAvatar,
            overrideSkin: heroSkin
        )

        ZStack {
            if still {
                let now = Date()
                let frame = driver.step(to: now, weaponHarness: weaponHarness, attackVfx: attackVfx, still: true)
                Canvas(rendersAsynchronously: false) { context, size in
                    GameArenaRenderer.draw(
                        context: &context,
                        size: size,
                        display: frame,
                        weaponHarness: weaponHarness,
                        heroAvatar: resolvedHero,
                        arenaTheme: arenaTheme,
                        tokens: stageTokens,
                        l10n: l10n,
                        now: now,
                        still: true,
                        compact: false
                    )
                }
            } else {
                TimelineView(.animation(minimumInterval: 1.0 / Double(max(1, fps)), paused: false)) { timeline in
                    let frame = driver.step(
                        to: timeline.date,
                        weaponHarness: weaponHarness,
                        attackVfx: attackVfx,
                        still: false
                    )
                    Canvas(rendersAsynchronously: false) { context, size in
                        GameArenaRenderer.draw(
                            context: &context,
                            size: size,
                            display: frame,
                            weaponHarness: weaponHarness,
                            heroAvatar: resolvedHero,
                            arenaTheme: arenaTheme,
                            tokens: stageTokens,
                            l10n: l10n,
                            now: timeline.date,
                            still: false,
                            compact: false
                        )
                    }
                }
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: 118)
        .background(
            GameSurfaceProbe(store: nil, requiresActiveApp: true, onScreen: $onScreen)
                .allowsHitTesting(false)
        )
        .background(stageTokens.surface2)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(
                    isPreviewOverride ? tokens.prismIris.opacity(0.6) : stageTokens.border,
                    lineWidth: isPreviewOverride ? 1.2 : 0.9
                )
        )
        .overlay(alignment: .topLeading) {
            HStack(spacing: 6) {
                HStack(spacing: 4) {
                    Circle()
                        .fill(isPreviewOverride ? stageTokens.prismIris : stageTokens.success)
                        .frame(width: 6, height: 6)
                    Text(
                        isPreviewOverride
                            ? l10n.tr("game.cosmetic.previewStageTry")
                            : l10n.tr("game.cosmetic.previewStageLive")
                    )
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(stageTokens.foreground)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 3.5)
                .background(Capsule().fill(stageTokens.background.opacity(0.75)))

                Text("\(GameFormatting.heroSkinName(heroSkin, l10n: l10n)) · \(GameFormatting.arenaThemeName(arenaTheme, l10n: l10n)) · \(GameFormatting.attackVfxName(attackVfx, l10n: l10n))")
                    .font(.system(size: 9.5, weight: .medium))
                    .foregroundStyle(stageTokens.secondaryForeground)
                    .lineLimit(1)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3.5)
                    .background(Capsule().fill(stageTokens.background.opacity(0.65)))

                if isPreviewOverride {
                    Button(action: onResetPreview) {
                        Text(l10n.tr("game.cosmetic.resetPreview"))
                            .font(.system(size: 9.5, weight: .bold))
                            .foregroundStyle(stageTokens.prismAmber)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3.5)
                            .background(Capsule().fill(stageTokens.background.opacity(0.80)))
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(8)
        }
    }
}
