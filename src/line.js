const crypto = require('crypto');
const axios = require('axios');
const { parseIntent, translate, generateEmailDraft, generateDailyReport } = require('./gemini');
const { addEvent, addRecurringEvent, updateEvent, deleteEvent, getEvents } = require('./calendar');
const { handleFileMessage, handleFileSaveIntent } = require('./drive');
const { setReminder } = require('./reminder');
const { getHistory, addMessage, setLastAction, getLastAction } = require('./conversation');
const { extractText, parseReceipt, formatReceiptResult, parseBusinessCard, formatBusinessCardResult, detectImageType } = require('./ocr');
const { registerExpense, formatExpenseList, getMonthlyTotal } = require('./expense');
const { addTask, completeTask, deleteTask, getAllTasks, formatTaskList } = require('./task');
const { recordAttendance, getTodayAttendance, formatAttendanceStatus } = require('./attendance');
const { getWeather, formatWeather } = require('./weather');
const { getTemplate, addTemplate, listTemplates, formatTemplateList } = require('./template');
const { getHelp } = require('./help');
const { calculate, convertUnit, formatCalcResult, formatConversionResult } = require('./calc');
const { transcribeAudio } = require('./speech');
const { extractPdfText, formatPdfContent } = require('./pdf');
const { registerClient, findClient, listClients, formatClientInfo, formatClientList } = require('./client');
const { listWorkflows } = require('./workflow');
const { recordAction } = require('./pattern');
const crowdScout = require('./crowd-scout');
const recorder = require('./recorder');

// 最後に読み取ったレシート情報を保存
const lastReceipts = new Map();

const LINE_API_URL = 'https://api.line.me/v2/bot/message';
const CHANNEL_ACCESS_TOKEN = (process.env.LINE_CHANNEL_ACCESS_TOKEN || '').trim();
const CHANNEL_SECRET = (process.env.LINE_CHANNEL_SECRET || '').trim();

// 署名検証
function validateSignature(body, signature) {
  const hash = crypto
    .createHmac('sha256', CHANNEL_SECRET)
    .update(body)
    .digest('base64');
  return hash === signature;
}

// LINE返信
async function replyMessage(replyToken, message) {
  try {
    await axios.post(
      `${LINE_API_URL}/reply`,
      {
        replyToken,
        messages: [{ type: 'text', text: message }],
      },
      {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${CHANNEL_ACCESS_TOKEN}`,
        },
      }
    );
  } catch (err) {
    console.error('LINE返信エラー:', err.response?.data || err.message);
  }
}

// LINEプッシュ通知
async function pushMessage(to, message) {
  try {
    await axios.post(
      `${LINE_API_URL}/push`,
      {
        to,
        messages: [{ type: 'text', text: message }],
      },
      {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${CHANNEL_ACCESS_TOKEN}`,
        },
      }
    );
  } catch (err) {
    console.error('LINEプッシュエラー:', err.response?.data || err.message);
  }
}

// ファイルコンテンツ取得
async function getFileContent(messageId) {
  const response = await axios.get(
    `https://api-data.line.me/v2/bot/message/${messageId}/content`,
    {
      headers: {
        Authorization: `Bearer ${CHANNEL_ACCESS_TOKEN}`,
      },
      responseType: 'arraybuffer',
    }
  );
  return Buffer.from(response.data);
}

// 曜日取得
function getDayOfWeek(dateStr) {
  const days = ['日', '月', '火', '水', '木', '金', '土'];
  const date = new Date(dateStr);
  return days[date.getDay()];
}

// 日付フォーマット
function formatDate(dateStr) {
  const date = new Date(dateStr);
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const dow = getDayOfWeek(dateStr);
  return `${month}/${day}（${dow}）`;
}

// Webhook処理
async function handleWebhook(req) {
  const signature = req.headers['x-line-signature'];
  const body = req.body;

  if (!validateSignature(body, signature)) {
    console.error('署名検証失敗');
    return;
  }

  const events = JSON.parse(body.toString()).events;

  for (const event of events) {
    // 記録中のグループは記録係だけが扱う（他の機能は動かさない）
    try {
      if (await recorder.handle(event)) continue;
    } catch (err) {
      // 記録中かどうか分からない時は、グループで勝手に発言しないよう何もしない
      console.error('記録係エラー:', err.message);
      if (event.source?.type === 'group' || event.source?.type === 'room') continue;
    }

    if (event.type !== 'message') continue;

    const replyToken = event.replyToken;
    const source = event.source;
    const userId = source.userId;
    const groupId = source.groupId || userId;
    const isGroup = source.type === 'group' || source.type === 'room';

    // グループの場合、テキストメッセージはメンション必須
    if (isGroup && event.message.type === 'text') {
      const mention = event.message.mention;
      // Bot自身への@だけに反応する（他の人への@では動かない）
      const hasBotMention = mention?.mentionees?.some(m => m.isSelf === true);

      // メンションがない場合はスキップ
      if (!hasBotMention) {
        continue;
      }

      // メンション部分を除去してテキストを取得
      event.message.text = event.message.text.replace(/@\S+/g, '').trim();
    }

    // グループの場合、画像・ファイル・音声も無視（1対1のみ処理）
    if (isGroup && (event.message.type === 'image' || event.message.type === 'file' || event.message.type === 'audio')) {
      continue;
    }

    // [crowd-scout] uid返信（1対1・「uid」ぴったり）
    if (!isGroup && event.message.type === 'text' && event.message.text.trim() === 'uid') {
      await replyMessage(replyToken, `あなたのuserId:\n${userId}`);
      continue;
    }

    // [cr-partnership] 「修正: 〜」 で cr-partnership GAS に転送
    // CRP_ALLOWED_USER_IDS(カンマ区切り)に含まれるuserIdだけ受け付ける
    if (!isGroup && event.message.type === 'text' && process.env.CRP_RELAY_URL && process.env.CRP_RELAY_TOKEN) {
      const allowed = (process.env.CRP_ALLOWED_USER_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
      if (allowed.includes(userId)) {
        const m = event.message.text.match(/^修正[:：]?\s*([\s\S]+)$/);
        if (m) {
          const instruction = m[1].trim();
          try {
            const r = await fetch(`${process.env.CRP_RELAY_URL}?action=line_relay&token=${encodeURIComponent(process.env.CRP_RELAY_TOKEN)}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ instruction, userId, timestamp: event.timestamp }),
            });
            const ok = r.ok;
            await replyMessage(replyToken, ok
              ? '修正指示を受け付けました。1分ほどで新しい判定がLINEで届きます。'
              : `修正指示の転送に失敗しました(status=${r.status})`);
          } catch (err) {
            await replyMessage(replyToken, '修正指示エラー: ' + err.message);
          }
          continue;
        }
      }
    }

    // [crowd-scout] 「N 揉んで」「N 応募文」コマンド（1対1のみ）
    if (!isGroup && event.message.type === 'text') {
      const csCmd = crowdScout.parseCommand(event.message.text);
      if (csCmd) {
        // Groq応答遅いのでcold start時reply期限切れる。先にAck返す
        try {
          await replyMessage(replyToken, `処理中... ${csCmd.kind}[${csCmd.number}]`);
        } catch (e) {
          console.error('[crowd-scout] ack fail', e);
        }
        try {
          let result;
          if (csCmd.kind === 'detail') result = await crowdScout.handleDetail(csCmd.number);
          else if (csCmd.kind === 'mome') result = await crowdScout.handleMome(csCmd.number);
          else if (csCmd.kind === 'application') result = await crowdScout.handleApplication(csCmd.number);
          else if (csCmd.kind === 'favorite') result = await crowdScout.handleFavorite(csCmd.number);
          else if (csCmd.kind === 'applied') result = await crowdScout.handleApplied(csCmd.number);
          else if (csCmd.kind === 'skip') result = await crowdScout.handleSkip(csCmd.number);
          if (!result) result = '(結果空)';
          await pushMessage(groupId, result);
        } catch (err) {
          console.error('[crowd-scout]', err);
          await pushMessage(groupId, `crowd-scout エラー: ${err.message}`);
        }
        continue;
      }
    }

    try {
      // ファイルメッセージの処理
      if (event.message.type === 'file') {
        const fileContent = await getFileContent(event.message.id);
        const fileName = event.message.fileName;

        // PDFの場合はテキスト抽出
        if (fileName.toLowerCase().endsWith('.pdf')) {
          await replyMessage(replyToken, '📄 PDF読み取り中...');
          try {
            const pdfResult = await extractPdfText(fileContent);
            const resultMsg = formatPdfContent(pdfResult);
            await pushMessage(groupId, resultMsg);
          } catch (err) {
            console.error('PDF読み取りエラー:', err);
            await pushMessage(groupId, '❌ PDF読み取りに失敗しました。');
          }
        } else {
          // 通常のファイル処理
          handleFileMessage(groupId, fileContent, fileName);
          await replyMessage(replyToken, '📎 ファイルを受け取りました。\n保存先やファイル名を教えてください。');
        }
        continue;
      }

      // 画像メッセージの処理（OCR - レシート/名刺判別）
      if (event.message.type === 'image') {
        await replyMessage(replyToken, '📸 画像を読み取り中...');

        try {
          const imageBuffer = await getFileContent(event.message.id);
          const text = await extractText(imageBuffer);
          const imageType = detectImageType(text);

          let resultMsg;

          if (imageType === 'card') {
            // 名刺として処理
            const card = parseBusinessCard(text);
            resultMsg = formatBusinessCardResult(card);
          } else {
            // レシートとして処理
            const receipt = parseReceipt(text);
            resultMsg = formatReceiptResult(receipt);

            // レシート情報を保存（後で経費登録に使う）
            if (receipt.total) {
              lastReceipts.set(groupId, {
                ...receipt,
                timestamp: Date.now(),
              });
            }
          }

          // プッシュメッセージで結果を送信（replyTokenは既に使用済み）
          await pushMessage(groupId, resultMsg);
        } catch (err) {
          console.error('OCRエラー:', err);
          await pushMessage(groupId, '❌ 画像の読み取りに失敗しました。');
        }
        continue;
      }

      // 音声メッセージの処理
      if (event.message.type === 'audio') {
        await replyMessage(replyToken, '🎤 音声を認識中...');

        try {
          const audioBuffer = await getFileContent(event.message.id);
          const transcription = await transcribeAudio(audioBuffer);

          if (transcription) {
            // 認識結果をテキストとして処理
            const history = getHistory(groupId);
            const lastAction = getLastAction(groupId);
            const result = await parseIntent(transcription, history, lastAction);

            addMessage(groupId, 'user', transcription);

            let responseMsg = `🎤 「${transcription}」\n\n`;

            if (result && result.intent) {
              // 音声からのテキストを通常のテキスト処理と同様に処理
              // ここでは認識結果を表示し、別途テキストとして送信してもらう
              responseMsg += '↑ 認識結果です。このまま処理しますか？';
            } else {
              responseMsg += '認識しました。';
            }

            await pushMessage(groupId, responseMsg);
          } else {
            await pushMessage(groupId, '❌ 音声を認識できませんでした。');
          }
        } catch (err) {
          console.error('音声認識エラー:', err);
          await pushMessage(groupId, '❌ 音声認識に失敗しました。');
        }
        continue;
      }

      // テキストメッセージの処理
      if (event.message.type === 'text') {
        const text = event.message.text;

        // 会話履歴と前回の操作を取得
        const history = getHistory(groupId);
        const lastAction = getLastAction(groupId);

        // 意図解析（会話履歴付き）
        const result = await parseIntent(text, history, lastAction);

        // ユーザーメッセージを履歴に追加
        addMessage(groupId, 'user', text);

        if (!result || !result.intent) {
          const errorMsg = '❌ メッセージを理解できませんでした。もう一度お試しください。';
          addMessage(groupId, 'assistant', errorMsg);
          await replyMessage(replyToken, errorMsg);
          continue;
        }

        let { intent, params } = result;

        // 直前の操作を参照している場合、パラメータを補完
        if (result.refersPrevious && lastAction) {
          if (!params.date && lastAction.date) params.date = lastAction.date;
          if (!params.title && lastAction.title) params.title = lastAction.title;
          if (!params.time && lastAction.time) params.time = lastAction.time;
        }

        let responseMsg = '';

        switch (intent) {
          case 'calendar_add': {
            const eventResult = await addEvent(
              params.date,
              params.time,
              params.title,
              params.duration || 60,
              params.location,
              params.memo
            );
            const dateFormatted = formatDate(params.date);
            const timeStr = params.time || '終日';
            let msg = `✅ 予定を登録しました！\n\n📅 ${dateFormatted} ${timeStr}\n📝 ${params.title}`;
            if (params.location) msg += `\n📍 ${params.location}`;
            if (params.memo) msg += `\n💬 ${params.memo}`;
            responseMsg = msg;

            // 最後の操作を保存
            setLastAction(groupId, {
              intent: 'calendar_add',
              date: params.date,
              time: params.time,
              title: params.title,
            });
            break;
          }

          case 'calendar_add_recurring': {
            const recurrence = params.recurrence || { frequency: 'weekly' };
            await addRecurringEvent(
              params.date,
              params.time,
              params.title,
              recurrence,
              params.duration || 60,
              params.location
            );

            // 繰り返しパターンの説明を生成
            let patternStr = '';
            switch (recurrence.frequency) {
              case 'daily':
                patternStr = recurrence.interval > 1 ? `${recurrence.interval}日ごと` : '毎日';
                break;
              case 'weekly':
                if (recurrence.days && recurrence.days.length > 0) {
                  patternStr = `毎週${recurrence.days.join('・')}曜`;
                } else {
                  patternStr = recurrence.interval > 1 ? `${recurrence.interval}週間ごと` : '毎週';
                }
                break;
              case 'monthly':
                if (recurrence.dayOfMonth) {
                  patternStr = `毎月${recurrence.dayOfMonth}日`;
                } else {
                  patternStr = '毎月';
                }
                break;
              case 'yearly':
                patternStr = '毎年';
                break;
            }

            const dateFormatted = formatDate(params.date);
            const timeStr = params.time || '終日';
            let msg = `✅ 繰り返し予定を登録しました！\n\n🔄 ${patternStr}\n📅 開始：${dateFormatted} ${timeStr}\n📝 ${params.title}`;
            if (params.location) msg += `\n📍 ${params.location}`;
            responseMsg = msg;

            setLastAction(groupId, {
              intent: 'calendar_add_recurring',
              date: params.date,
              time: params.time,
              title: params.title,
            });
            break;
          }

          case 'calendar_update': {
            const updateResult = await updateEvent(
              params.date,
              params.title,
              params.newDate,
              params.newTime,
              params.newTitle
            );
            if (updateResult.success) {
              const newDateStr = params.newDate || params.date;
              const newTimeStr = params.newTime || params.time || '終日';
              const newTitleStr = params.newTitle || params.title;
              responseMsg = `✅ 予定を変更しました！\n\n📅 ${formatDate(newDateStr)} ${newTimeStr}\n📝 ${newTitleStr}`;

              setLastAction(groupId, {
                intent: 'calendar_update',
                date: newDateStr,
                time: params.newTime || params.time,
                title: newTitleStr,
              });
            } else {
              responseMsg = `❌ ${updateResult.error}`;
            }
            break;
          }

          case 'calendar_delete': {
            const deleted = await deleteEvent(params.date, params.title);
            if (deleted) {
              responseMsg = `✅ 予定「${params.title}」を削除しました。`;
            } else {
              responseMsg = `❌ 予定「${params.title}」が見つかりませんでした。`;
            }
            break;
          }

          case 'calendar_get': {
            const startDate = params.startDate || params.date;
            const endDate = params.endDate || params.date;
            const calEvents = await getEvents(startDate, endDate);

            if (calEvents.length === 0) {
              responseMsg = '📅 該当する予定はありません。';
            } else {
              // 日付ごとにグループ化
              const grouped = {};
              for (const ev of calEvents) {
                const dateKey = ev.start.dateTime
                  ? ev.start.dateTime.split('T')[0]
                  : ev.start.date;
                if (!grouped[dateKey]) grouped[dateKey] = [];
                const timeStr = ev.start.dateTime
                  ? ev.start.dateTime.split('T')[1].substring(0, 5)
                  : '終日';
                grouped[dateKey].push(`- ${timeStr}：${ev.summary}`);
              }

              let msg = `📅 予定一覧\n`;
              for (const [date, items] of Object.entries(grouped)) {
                msg += `\n${formatDate(date)}\n${items.join('\n')}`;
              }
              responseMsg = msg;
            }
            break;
          }

          case 'drive_save': {
            const saveResult = await handleFileSaveIntent(groupId, params.fileName, params.folderPath);
            if (saveResult.success) {
              responseMsg = `✅ 保存しました！\n\n📁 フォルダ：${saveResult.folderName}\n🔗 ${saveResult.fileUrl}`;
            } else {
              responseMsg = `❌ ${saveResult.error}`;
            }
            break;
          }

          case 'reminder_set': {
            const reminderResult = setReminder(
              groupId,
              params.date,
              params.time,
              params.title || params.message
            );
            if (reminderResult.success) {
              const dateFormatted = formatDate(params.date);
              responseMsg = `⏰ リマインダーをセットしました！\n\n📅 ${dateFormatted} ${params.time}\n「${params.title || params.message}」をお知らせします`;

              setLastAction(groupId, {
                intent: 'reminder_set',
                date: params.date,
                time: params.time,
                title: params.title || params.message,
              });
            } else {
              responseMsg = `❌ リマインダーの設定に失敗しました。`;
            }
            break;
          }

          case 'expense_register': {
            // 直前のレシート読み取り結果を使用
            const lastReceipt = lastReceipts.get(groupId);

            if (!lastReceipt || Date.now() - lastReceipt.timestamp > 10 * 60 * 1000) {
              responseMsg = '❌ レシート情報が見つかりません。\n先にレシートの画像を送ってください。';
            } else {
              const expense = await registerExpense({
                date: lastReceipt.date,
                store: lastReceipt.store,
                amount: lastReceipt.total,
                category: params.expenseCategory || 'その他',
                memo: params.expenseMemo || '',
              });

              responseMsg = `✅ 経費を登録しました！\n\n📅 ${expense.date}\n🏪 ${expense.store}\n💰 ¥${expense.amount.toLocaleString()}\n📂 ${expense.category}`;
              if (expense.memo) responseMsg += `\n💬 ${expense.memo}`;

              // 使用済みのレシート情報を削除
              lastReceipts.delete(groupId);
            }
            break;
          }

          case 'expense_bulk': {
            const items = params.expenseItems || [];
            if (items.length === 0) {
              responseMsg = '❌ 経費項目が見つかりません。';
            } else {
              const today = new Date().toISOString().split('T')[0];
              let total = 0;
              let registered = 0;

              for (const item of items) {
                try {
                  await registerExpense({
                    date: today,
                    store: item.name || '不明',
                    amount: item.amount || 0,
                    category: item.category || 'その他',
                    memo: '',
                  });
                  total += item.amount || 0;
                  registered++;
                } catch (err) {
                  console.error('一括経費登録エラー:', err);
                }
              }

              responseMsg = `✅ 経費を一括登録しました！\n\n📝 ${registered}件\n💰 合計 ¥${total.toLocaleString()}`;

              for (const item of items) {
                responseMsg += `\n・${item.name}：¥${(item.amount || 0).toLocaleString()}`;
              }
            }
            break;
          }

          case 'task_add': {
            const task = await addTask(
              groupId,
              params.taskTitle || params.title,
              params.taskDueDate || params.date,
              params.taskPriority || 'normal'
            );
            const priorityLabel = { high: '🔴 高', normal: '⚪ 中', low: '🔵 低' };
            let msg = `✅ タスクを追加しました！\n\n📝 ${task.title}`;
            if (task.dueDate) msg += `\n📅 期限：${task.dueDate}`;
            msg += `\n⚡ 優先度：${priorityLabel[task.priority]}`;
            responseMsg = msg;
            break;
          }

          case 'task_bulk': {
            const items = params.taskItems || [];
            if (items.length === 0) {
              responseMsg = '❌ タスクが見つかりません。';
            } else {
              let registered = 0;
              const addedTasks = [];

              for (const item of items) {
                try {
                  const task = await addTask(
                    groupId,
                    item.title,
                    item.dueDate || null,
                    item.priority || 'normal'
                  );
                  addedTasks.push(task);
                  registered++;
                } catch (err) {
                  console.error('一括タスク登録エラー:', err);
                }
              }

              responseMsg = `✅ タスクを一括登録しました！\n\n📝 ${registered}件`;

              for (const task of addedTasks) {
                responseMsg += `\n・${task.title}`;
              }
            }
            break;
          }

          case 'task_complete': {
            const completed = await completeTask(groupId, params.taskTitle || params.title);
            if (completed) {
              responseMsg = `✅ タスク「${completed.title}」を完了しました！`;
            } else {
              responseMsg = '❌ タスクが見つかりませんでした。';
            }
            break;
          }

          case 'task_delete': {
            const deleted = deleteTask(groupId, params.taskTitle || params.title);
            if (deleted) {
              responseMsg = `✅ タスクを削除しました。`;
            } else {
              responseMsg = '❌ タスクが見つかりませんでした。';
            }
            break;
          }

          case 'task_list': {
            const allTasks = getAllTasks(groupId);
            responseMsg = formatTaskList(allTasks, true);
            break;
          }

          case 'attendance_in': {
            const record = await recordAttendance(userId, 'in', params.memo || '');
            responseMsg = `🌅 おはようございます！\n\n出勤時刻：${record.time}\n\n今日も頑張りましょう！`;
            break;
          }

          case 'attendance_out': {
            const record = await recordAttendance(userId, 'out', params.memo || '');
            const today = await getTodayAttendance(userId);

            let msg = `🌙 お疲れさまでした！\n\n退勤時刻：${record.time}`;

            if (today.clockIn) {
              const inTime = today.clockIn.split(':').map(Number);
              const outTime = record.time.split(':').map(Number);
              const minutes = (outTime[0] * 60 + outTime[1]) - (inTime[0] * 60 + inTime[1]);
              const hours = Math.floor(minutes / 60);
              const mins = minutes % 60;
              msg += `\n⏱️ 勤務時間：${hours}時間${mins}分`;
            }

            responseMsg = msg;
            break;
          }

          case 'attendance_status': {
            const today = await getTodayAttendance(userId);
            responseMsg = formatAttendanceStatus(today);
            break;
          }

          case 'weather': {
            const city = params.weatherCity || '東京';
            const days = params.weatherDays || 1;
            const weather = await getWeather(city, days);
            responseMsg = formatWeather(weather);
            break;
          }

          case 'translate': {
            const text = params.translateText;
            const targetLang = params.translateTo || '英語';
            if (!text) {
              responseMsg = '❌ 翻訳するテキストを指定してください。';
            } else {
              const translated = await translate(text, targetLang);
              if (translated) {
                responseMsg = `🌐 翻訳（→${targetLang}）\n\n${translated}`;
              } else {
                responseMsg = '❌ 翻訳に失敗しました。';
              }
            }
            break;
          }

          case 'email_draft': {
            const email = await generateEmailDraft(
              params.emailTo,
              params.emailType,
              params.emailSubject
            );
            if (email) {
              responseMsg = `📧 メール下書き\n\n${email}`;
            } else {
              responseMsg = '❌ メール作成に失敗しました。';
            }
            break;
          }

          case 'daily_report': {
            const report = await generateDailyReport(
              params.dailyReportTasks,
              params.dailyReportTomorrow,
              params.dailyReportNotes
            );
            if (report) {
              responseMsg = `📝 ${report}`;
            } else {
              responseMsg = '❌ 日報作成に失敗しました。';
            }
            break;
          }

          case 'template_get': {
            const template = getTemplate(groupId, params.templateName);
            if (template) {
              responseMsg = `📋 ${params.templateName}\n\n${template}`;
            } else {
              responseMsg = `❌ 「${params.templateName}」という定型文は見つかりません。\n「定型文一覧」で確認できます。`;
            }
            break;
          }

          case 'template_add': {
            if (!params.templateName || !params.templateContent) {
              responseMsg = '❌ 定型文の名前と内容を指定してください。\n例：「挨拶2＝お世話になります」';
            } else {
              addTemplate(groupId, params.templateName, params.templateContent);
              responseMsg = `✅ 定型文「${params.templateName}」を登録しました！`;
            }
            break;
          }

          case 'template_list': {
            const templates = listTemplates(groupId);
            responseMsg = formatTemplateList(templates);
            break;
          }

          case 'help': {
            responseMsg = getHelp();
            break;
          }

          case 'calculate': {
            const result = calculate(params.calcExpression);
            if (result !== null) {
              responseMsg = formatCalcResult(result);
            } else {
              responseMsg = '❌ 計算できませんでした。';
            }
            break;
          }

          case 'convert_unit': {
            const conv = convertUnit(params.convertValue, params.convertUnit);
            if (conv) {
              responseMsg = formatConversionResult(conv);
            } else {
              responseMsg = '❌ 対応していない単位です。\n対応: マイル、キロ、フィート、インチ、ポンド、華氏、摂氏、坪、ガロン';
            }
            break;
          }

          case 'client_register': {
            const client = await registerClient({
              name: params.clientName || params.title,
              shortName: params.clientShortName,
              billingDay: params.billingDay,
              contact: params.clientContact,
              email: params.clientEmail,
            });
            responseMsg = `✅ クライアントを登録しました！\n\n🏢 ${client.name}（${client.shortName}）`;
            break;
          }

          case 'client_info': {
            const client = await findClient(params.clientName || params.title);
            responseMsg = formatClientInfo(client);
            break;
          }

          case 'client_list': {
            const clients = await listClients();
            responseMsg = formatClientList(clients);
            break;
          }

          case 'workflow_list': {
            const wfs = listWorkflows(groupId);
            let msg = '🔄 ワークフロー一覧\n\n【自動実行】';
            for (const wf of wfs.default) {
              msg += `\n・${wf.name}`;
            }
            if (wfs.custom.length > 0) {
              msg += '\n\n【カスタム】';
              for (const wf of wfs.custom) {
                msg += `\n・${wf.name}`;
              }
            }
            responseMsg = msg;
            break;
          }

          case 'chat': {
            responseMsg = params.message || result.response || 'お手伝いできることはありますか？';
            break;
          }

          default:
            responseMsg = '❌ 対応していない操作です。';
        }

        // 修正があれば表示
        if (result.corrected) {
          responseMsg = `💡 ${result.corrected}\n\n${responseMsg}`;
        }

        // 提案があれば追加
        if (result.suggestion) {
          responseMsg += `\n\n💡 ${result.suggestion}`;
        }

        // アシスタントの返答を履歴に追加
        addMessage(groupId, 'assistant', responseMsg);
        await replyMessage(replyToken, responseMsg);
      }
    } catch (err) {
      console.error('メッセージ処理エラー:', err);
      await replyMessage(replyToken, `❌ エラーが発生しました：${err.message}`);
    }
  }
}

module.exports = {
  handleWebhook,
  pushMessage,
  formatDate,
  getDayOfWeek,
};
