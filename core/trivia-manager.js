import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { pickQuestions } from './trivia-questions.js';
import { displayNameFor } from '../utils/display-name.js';
import { themeColor } from './guild-theme.js';
import { namesFor } from './user-resolve.js';
import { updateChallengeProgress } from './daily-challenges-manager.js';
import { addCurrency, economyStatus } from './economy-manager.js';
import { getConfig as getFeatureConfig } from './feature-config.js';
import { blankAnswer, blanksEnabled } from './trivia-hint.js';
import { openGames, editGameMessage } from './open-games.js';

// Running games. They survive a restart, and end five minutes after the last answer (timeUp).
// state: questions, currentQuestion, currentAnswers, score, correctAnswers, startTime, category, difficulty, showBlanks
export const triviaGames = openGames('trivia', { minutes: 5, timeout: timeUp });

// Daily-challenge progress is fire-and-forget: a failure there must never break the game.
function trackChallenge(guildId, userId, challengeType) {
    updateChallengeProgress(guildId, userId, challengeType, 1).catch(err =>
        logger.warn('[Trivia] Daily challenge progress failed', { error: err.message, guildId, userId, challengeType }));
}

// The Arcade page's "Show the answer as blanks" switch. Off when it was never saved or cannot be read.
async function showBlanksFor(guildId) {
    try {
        return blanksEnabled(await getFeatureConfig('arcade', guildId));
    } catch (err) {
        logger.warn('[Trivia] Could not read the Arcade page settings', { error: err.message, guildId });
        return false;
    }
}

export async function handleStart(interaction) {
    const category = interaction.options.getString('category') || 'random';
    const difficulty = interaction.options.getString('difficulty');
    const questionCount = interaction.options.getInteger('questions') || 5;

    // Check if user already has an active game
    if (await triviaGames.of(interaction.guild.id, interaction.user.id)) {
        return interaction.reply({
            content: '❌ You already have an active trivia game! Finish it first. It ends by itself five minutes after your last answer.',
            ephemeral: true
        });
    }

    await interaction.deferReply();

    const questions = await pickQuestions({ guildId: interaction.guild.id, category, difficulty, count: questionCount });

    if (questions.length === 0) {
        return interaction.editReply({
            content: 'The question service does not answer right now. Try again in a minute. Questions your server adds on the Trivia page of the dashboard always work.'
        });
    }

    // Initialize game session
    const game = await triviaGames.open({
        key: `${interaction.guild.id}-${interaction.user.id}-${Date.now()}`,
        guildId: interaction.guild.id,
        userId: interaction.user.id,
        channelId: interaction.channel.id,
        state: {
            questions,
            currentQuestion: 0,
            score: 0,
            correctAnswers: 0,
            startTime: Date.now(),
            category,
            difficulty: difficulty || 'mixed',
            showBlanks: await showBlanksFor(interaction.guild.id)
        }
    });

    // Send first question
    await sendQuestion(interaction, game);
}

export async function sendQuestion(interaction, running) {
    const game = running.state;

    const question = game.questions[game.currentQuestion];
    if (!question) {
        // Game completed
        return endGame(interaction, running);
    }

    // Prepare answers (shuffle correct and incorrect)
    const allAnswers = [question.correct_answer, ...JSON.parse(question.incorrect_answers)];
    shuffleArray(allAnswers);
    // Buttons carry the answer's index, not its text: custom ids are capped at 100 chars, and a
    // long (e.g. server-written) answer would otherwise make the whole question fail to send.
    game.currentAnswers = allAnswers;
    // Kept before it is shown; false when the time ran out meanwhile
    if (!await triviaGames.save(running)) return;

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'primary'))
        .setTitle(`🧠 Trivia Question ${game.currentQuestion + 1}/${game.questions.length}`)
        .setDescription(question.question)
        .addFields(
            { name: '📚 Category', value: getCategoryDisplay(question.category), inline: true },
            { name: '⚡ Difficulty', value: getDifficultyDisplay(question.difficulty), inline: true },
            { name: '💰 Points', value: `${question.points_value}`, inline: true }
        )
        .setFooter({ text: `Score: ${game.score} | Correct: ${game.correctAnswers}/${game.currentQuestion}` })
        .setTimestamp();

    // Optional hint (Arcade page): the answer as underscores, one per letter.
    if (game.showBlanks) {
        const hint = blankAnswer(question.correct_answer);
        if (hint) embed.addFields({ name: '💡 Hint', value: hint, inline: false });
    }

    // Create buttons for answers
    const buttons = new ActionRowBuilder();
    const answerEmojis = ['🇦', '🇧', '🇨', '🇩'];

    allAnswers.forEach((answer, index) => {
        buttons.addComponents(
            new ButtonBuilder()
                .setCustomId(`trivia_answer_${running.key}_${game.currentQuestion}_${index}`)
                .setLabel(`${String.fromCharCode(65 + index)}. ${answer.length > 50 ? answer.substring(0, 50) + '...' : answer}`)
                .setStyle(ButtonStyle.Primary)
                .setEmoji(answerEmojis[index])
        );
    });

    const message = await interaction.editReply({
        embeds: [embed],
        components: [buttons]
    });
    if (!running.messageId && message?.id) {
        running.messageId = message.id;
        await triviaGames.save(running);
    }
}

/** The last question is answered: count the game once and show the score. */
export async function endGame(interaction, running) {
    if (!await triviaGames.close(running)) return;
    await interaction.editReply({ embeds: [await results(running)], components: [] });
}

/** Nobody answered for five minutes (core/open-games.js has closed the game): the score so far counts. */
async function timeUp(running) {
    const embed = running.state.currentQuestion > 0
        ? await results(running, { late: true })
        : new EmbedBuilder().setColor('#808080').setTitle('Time is up')
            .setDescription('No question was answered, so this game does not count. Start another one with `/arcade trivia start`.');
    await editGameMessage(running, { embeds: [embed], components: [] });
}

/** Write the finished game down (stats, coins, achievements, daily challenges) and return the embed with the score. */
async function results(running, { late = false } = {}) {
    const game = { ...running.state, guildId: running.guildId, userId: running.userId };

    const duration = Math.floor((Date.now() - game.startTime) / 1000);
    const accuracy = game.questions.length > 0 ? Math.round((game.correctAnswers / game.questions.length) * 100) : 0;

    // Daily challenges: the player took part; a win (same rule as game_stats below) also counts
    trackChallenge(game.guildId, game.userId, 'trivia');
    trackChallenge(game.guildId, game.userId, 'games');
    if (game.correctAnswers > game.questions.length / 2) {
        trackChallenge(game.guildId, game.userId, 'trivia_win');
    }

    // Update database stats
    let newAchievements = [];
    let economyReward = 0;
    try {
        // Get or create game stats
        const [[stats]] = await pool.execute(
            "SELECT * FROM game_stats WHERE guild_id = ? AND user_id = ? AND game_type = 'trivia'",
            [game.guildId, game.userId]
        );

        if (stats) {
            const won = game.correctAnswers > game.questions.length / 2 ? 1 : 0;
            const newStreak = won ? stats.current_streak + 1 : 0;

            await pool.execute(
                `UPDATE game_stats
                 SET games_played = games_played + 1,
                     games_won = games_won + ?,
                     games_lost = games_lost + ?,
                     total_score = total_score + ?,
                     best_score = GREATEST(best_score, ?),
                     current_streak = ?,
                     best_streak = GREATEST(best_streak, ?),
                     last_played = NOW()
                 WHERE guild_id = ? AND user_id = ? AND game_type = 'trivia'`,
                [won, won ? 0 : 1, game.score, game.score, newStreak, newStreak, game.guildId, game.userId]
            );
        } else {
            const won = game.correctAnswers > game.questions.length / 2 ? 1 : 0;
            await pool.execute(
                `INSERT INTO game_stats (guild_id, user_id, game_type, games_played, games_won, games_lost, total_score, best_score, current_streak, best_streak)
                 VALUES (?, ?, 'trivia', 1, ?, ?, ?, ?, ?, ?)`,
                [game.guildId, game.userId, won, won ? 0 : 1, game.score, game.score, won ? 1 : 0, won ? 1 : 0]
            );
        }

        // Log game history
        await pool.execute(
            `INSERT INTO game_history (guild_id, user_id, game_type, result, score, duration)
             VALUES (?, ?, 'trivia', ?, ?, ?)`,
            [
                game.guildId,
                game.userId,
                game.correctAnswers > game.questions.length / 2 ? 'win' : 'loss',
                game.score,
                duration
            ]
        );

        // Coins for the score, where the economy is switched on
        const coins = Math.floor(game.score * 5);
        if (coins > 0 && await economyStatus(game.guildId) === 'enabled') {
            await addCurrency(game.guildId, game.userId, coins, `Trivia game reward (${game.correctAnswers}/${game.questions.length} correct)`);
            economyReward = coins;
        }

        // Check for achievements (returns only the ones earned for the first time just now)
        newAchievements = await checkAchievements(game.guildId, game.userId, stats, game);

    } catch (error) {
        logger.error('[Trivia] Error updating stats:', { error: error.message });
    }

    // Create results embed
    const embed = new EmbedBuilder()
        .setColor(accuracy >= 70 ? '#00FF00' : accuracy >= 50 ? '#FFA500' : '#FF0000')
        .setTitle('🎯 Trivia Game Completed!')
        .setDescription(`Great job, <@${game.userId}>!`)
        .addFields(
            { name: '✅ Correct Answers', value: `${game.correctAnswers}/${game.questions.length}`, inline: true },
            { name: '💯 Accuracy', value: `${accuracy}%`, inline: true },
            { name: '💰 Final Score', value: `${game.score}`, inline: true },
            { name: '⏱️ Duration', value: `${duration}s`, inline: true }
        )
        .setTimestamp();

    if (economyReward > 0) {
        embed.addFields({ name: '🪙 Coins Earned', value: `+${economyReward.toLocaleString()}`, inline: true });
    }

    if (newAchievements.length) {
        embed.addFields({
            name: newAchievements.length === 1 ? 'Achievement unlocked' : 'Achievements unlocked',
            value: newAchievements.map(a => `**${a.name}** - ${a.description}`).join('\n'),
        });
    }

    // Performance message
    if (accuracy === 100) {
        embed.setDescription(`🏆 **PERFECT SCORE!** Excellent work, <@${game.userId}>!`);
    } else if (accuracy >= 80) {
        embed.setDescription(`⭐ **GREAT JOB!** You really know your stuff, <@${game.userId}>!`);
    } else if (accuracy >= 60) {
        embed.setDescription(`👍 **GOOD EFFORT!** Not bad, <@${game.userId}>!`);
    } else {
        embed.setDescription(`📚 **KEEP TRYING!** Practice makes perfect, <@${game.userId}>!`);
    }

    if (late) {
        embed.setTitle('Time is up')
            .setDescription(`<@${game.userId}> answered ${game.currentQuestion} of ${game.questions.length} questions. A game ends five minutes after the last answer, and what was answered counts.`);
    }
    return embed;
}

export async function handleStats(interaction) {
    const targetUser = interaction.options.getUser('user') || interaction.user;

    const [[stats]] = await pool.execute(
        "SELECT * FROM game_stats WHERE guild_id = ? AND user_id = ? AND game_type = 'trivia'",
        [interaction.guild.id, targetUser.id]
    );

    if (!stats) {
        return interaction.reply({
            content: targetUser.id === interaction.user.id
                ? "❌ You haven't played any trivia games yet! Use `/arcade trivia start` to begin."
                : `❌ ${displayNameFor(targetUser, interaction.guild)} hasn't played any trivia games yet.`,
            ephemeral: true
        });
    }

    const winRate = stats.games_played > 0 ? Math.round((stats.games_won / stats.games_played) * 100) : 0;
    const avgScore = stats.games_played > 0 ? Math.round(stats.total_score / stats.games_played) : 0;

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'primary'))
        .setTitle(`🧠 Trivia Statistics - ${displayNameFor(targetUser, interaction.guild)}`)
        .setThumbnail(targetUser.displayAvatarURL())
        .addFields(
            { name: '🎮 Games Played', value: `${stats.games_played}`, inline: true },
            { name: '🏆 Games Won', value: `${stats.games_won}`, inline: true },
            { name: '❌ Games Lost', value: `${stats.games_lost}`, inline: true },
            { name: '💯 Win Rate', value: `${winRate}%`, inline: true },
            { name: '💰 Total Score', value: `${stats.total_score.toLocaleString()}`, inline: true },
            { name: '⭐ Best Score', value: `${stats.best_score}`, inline: true },
            { name: '📊 Avg Score', value: `${avgScore}`, inline: true },
            { name: '🔥 Current Streak', value: `${stats.current_streak}`, inline: true },
            { name: '🏅 Best Streak', value: `${stats.best_streak}`, inline: true }
        )
        .setFooter({ text: `Last played: ${new Date(stats.last_played).toLocaleDateString()}` })
        .setTimestamp();

    const achievements = await getTriviaAchievements(interaction.guild.id, targetUser.id);
    if (achievements.length) {
        embed.addFields({
            name: `Achievements (${achievements.length})`,
            value: achievements
                .map(a => `**${a.achievement_name}** - ${a.achievement_description || ''} (<t:${Math.floor(new Date(a.earned_at).getTime() / 1000)}:d>)`)
                .join('\n')
                .slice(0, 1024),
        });
    }

    await interaction.reply({ embeds: [embed] });
}

export async function handleLeaderboard(interaction) {
    const [topPlayers] = await pool.execute(
        `SELECT user_id, total_score, games_played, games_won, best_streak
         FROM game_stats
         WHERE guild_id = ? AND game_type = 'trivia'
         ORDER BY total_score DESC
         LIMIT 10`,
        [interaction.guild.id]
    );

    if (topPlayers.length === 0) {
        return interaction.reply({
            content: '❌ No trivia games have been played in this server yet!',
            ephemeral: true
        });
    }

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'warning'))
        .setTitle('🏆 Trivia Leaderboard')
        .setDescription('Top 10 trivia masters in this server');

    let description = '';
    await interaction.deferReply();
    const name = await namesFor(interaction.guild, interaction.client, topPlayers.map((p) => p.user_id));
    for (let i = 0; i < topPlayers.length; i++) {
        const player = topPlayers[i];
        const username = name(player.user_id);
        const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `${i + 1}.`;
        const winRate = player.games_played > 0 ? Math.round((player.games_won / player.games_played) * 100) : 0;

        description += `${medal} **${username}** - ${player.total_score.toLocaleString()} pts (${winRate}% WR, ${player.best_streak} streak)\n`;
    }

    embed.setDescription(description);
    embed.setFooter({ text: `Total players: ${topPlayers.length}` });

    await interaction.editReply({ embeds: [embed] });
}

export async function checkAchievements(guildId, userId, oldStats, game) {
    try {
        const achievements = [];

        // Perfect Score Achievement
        if (game.correctAnswers === game.questions.length && game.questions.length >= 5) {
            achievements.push({
                type: 'trivia_perfect_score',
                name: '🎯 Perfect Score',
                description: `Answered all ${game.questions.length} questions correctly!`
            });
        }

        // Speed Demon Achievement
        const duration = Math.floor((Date.now() - game.startTime) / 1000);
        if (game.correctAnswers >= 5 && duration <= 30) {
            achievements.push({
                type: 'trivia_speed_demon',
                name: '⚡ Speed Demon',
                description: 'Completed 5+ questions in under 30 seconds!'
            });
        }

        // Streak Master Achievement — the streak including this game (endGame's won rule), so a
        // loss after a 10-game run does not award it.
        const wonThis = game.correctAnswers > game.questions.length / 2;
        const streakNow = wonThis ? (oldStats?.current_streak || 0) + 1 : 0;
        if (streakNow >= 10) {
            achievements.push({
                type: 'trivia_streak_master',
                name: '🔥 Streak Master',
                description: 'Won 10 trivia games in a row!'
            });
        }

        // Insert new achievements. INSERT IGNORE hits the (guild, user, type) unique key for
        // ones already held, so affectedRows tells us which were earned just now.
        const earned = [];
        for (const achievement of achievements) {
            const [result] = await pool.execute(
                `INSERT IGNORE INTO game_achievements (guild_id, user_id, achievement_type, achievement_name, achievement_description)
                 VALUES (?, ?, ?, ?, ?)`,
                [guildId, userId, achievement.type, achievement.name, achievement.description]
            );
            if (result?.affectedRows) earned.push(achievement);
        }
        return earned;
    } catch (error) {
        logger.error('[Trivia] Error checking achievements:', { error: error.message });
        return [];
    }
}

/** Trivia achievements a user holds in a guild, oldest first. */
export async function getTriviaAchievements(guildId, userId) {
    try {
        const [rows] = await pool.execute(
            `SELECT achievement_name, achievement_description, earned_at FROM game_achievements
              WHERE guild_id = ? AND user_id = ? AND achievement_type LIKE 'trivia\\_%'
              ORDER BY earned_at ASC`,
            [guildId, userId]
        );
        return rows;
    } catch (error) {
        logger.error('[Trivia] Error loading achievements:', { error: error.message });
        return [];
    }
}

export function getCategoryDisplay(category) {
    const categories = {
        'general': '🧠 General Knowledge',
        'science': '🔬 Science & Nature',
        'history': '📜 History',
        'geography': '🌍 Geography',
        'entertainment': '🎬 Entertainment',
        'sports': '⚽ Sports',
        'technology': '💻 Technology',
        'music': '🎵 Music',
        'art': '🎨 Art & Literature',
        'gaming': '🎮 Video Games'
    };
    return categories[category] || category;
}

export function getDifficultyDisplay(difficulty) {
    const difficulties = {
        'easy': '🌱 Easy',
        'medium': '⚡ Medium',
        'hard': '🔥 Hard'
    };
    return difficulties[difficulty] || difficulty;
}

export function shuffleArray(array) {
    for (let i = array.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [array[i], array[j]] = [array[j], array[i]];
    }
}

// Handle button interactions
export async function handleButton(interaction) {
    if (!interaction.customId.startsWith('trivia_answer_')) return false;

    // trivia_answer_<gameId>_<questionIndex>_<answerIndex>
    const parts = interaction.customId.split('_');
    const questionIndex = Number(parts[3]);
    const answerIndex = Number(parts[4]);

    const running = await triviaGames.get(parts[2]);
    if (!running) {
        return interaction.reply({
            content: '❌ This trivia game is over. Start another one with `/arcade trivia start`.',
            ephemeral: true
        });
    }

    if (interaction.user.id !== running.userId) {
        return interaction.reply({
            content: '❌ This is not your trivia game!',
            ephemeral: true
        });
    }

    const game = running.state;
    if (running.awaitingNext) {
        return interaction.reply({
            content: '❌ You already answered that question.',
            ephemeral: true
        });
    }
    if (questionIndex !== game.currentQuestion) {
        // An answered question is still on the message: the bot restarted before it could show the next one
        await interaction.deferUpdate();
        await sendQuestion(interaction, running);
        return true;
    }

    const question = game.questions[game.currentQuestion];
    const answer = game.currentAnswers?.[answerIndex];
    const correct = answer === question.correct_answer;
    running.awaitingNext = true;   // in this process only

    if (correct) {
        game.score += question.points_value;
        game.correctAnswers++;
    }
    game.currentQuestion++;
    const stored = triviaGames.save(running);

    // Send feedback
    const feedbackEmbed = new EmbedBuilder()
        .setColor(correct ? '#00FF00' : '#FF0000')
        .setTitle(correct ? '✅ Correct!' : '❌ Incorrect!')
        .setDescription(correct
            ? `**+${question.points_value} points!**`
            : `The correct answer was: **${question.correct_answer}**`)
        .setFooter({ text: `Score: ${game.score}` });

    // Acknowledge the click by deferring an update of the question message, then send the
    // feedback privately. Deferring (rather than replying) is what lets sendQuestion/endGame
    // editReply that same message with the next question or the results; replying here made
    // the next sendQuestion call reply() a second time and throw, so games stalled after Q1.
    // When Discord no longer takes this click, the next one on the same message brings the next question.
    await interaction.deferUpdate().catch((error) => { running.awaitingNext = false; throw error; });
    await stored;

    // Move to next question
    setTimeout(async () => {
        running.awaitingNext = false;
        try {
            await sendQuestion(interaction, running);
        } catch (error) {
            logger.error('[Trivia] Error sending next question', { error: error.message, game: running.key });
        }
    }, 2000);

    await interaction.followUp({
        embeds: [feedbackEmbed],
        ephemeral: true
    });
    return true;
}
