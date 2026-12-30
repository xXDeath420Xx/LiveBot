// Screenshot for the forms guide: dashboard/views/partials/manage/forms.ejs with one form open. The page loads the form, its panels,
// its saved replies and its responses after rendering (dashboard/server.js, /manage/:guildId/forms/...); those answers are invented here.
import { TYPES } from '../../../core/form-questions.js';

export default async function ({ manage, ctx, demo }) {
    const { channel } = demo;
    const form = { form_id: 1, form_name: 'Staff application', form_description: 'For members who want to help keep Maple Hollow friendly. Takes about five minutes.', submit_channel_id: channel['mod-log'].id, dm_user_ids: [], show_questions_on_panel: 1, auto_reply: 0, dm_on_submit: 1 };
    const q = (question_id, question_text, question_type, question_options = null, extra = {}) => ({ question_id, form_id: 1, question_order: question_id, question_text, question_type, question_options, is_required: 1, placeholder: '', field_label: null, ...extra });
    const questions = [
        q(1, 'What would you like to help with?', 'multiselect', ['Welcoming new members', 'Answering tickets', 'Running events']),
        q(2, 'When are you usually around?', 'select', ['Mornings', 'Afternoons', 'Evenings', 'Weekends only']),
        q(3, 'Tell us about a time you calmed down an argument.', 'paragraph', null, { is_required: 0 }),
    ];
    const at = (re, fn) => ctx.stub(re, fn);
    at(/^\/manage\/\d+\/forms\/question-types$/, () => ({ types: TYPES, fieldLimit: 5, optionLimit: 25 }));
    at(/^\/manage\/\d+\/forms\/1\/questions$/, () => ({ form, questions, types: TYPES, fieldLimit: 5, optionLimit: 25 }));
    at(/^\/manage\/\d+\/forms\/1\/posted-panels$/, () => ({ panels: [] }));
    at(/^\/manage\/\d+\/forms\/1\/panels$/, () => ({ panels: [] }));
    at(/^\/manage\/\d+\/forms\/1\/reply-templates$/, () => ({ templates: [], bodyLimit: 4000 }));
    at(/^\/manage\/\d+\/forms\/1\/submissions$/, () => ({ submissions: [] }));
    manage('forms-page', 'forms', {
        forms: [
            { form_id: 1, form_name: form.form_name, question_count: 3, submission_count: 12, panel_count: 0 },
            { form_id: 2, form_name: 'Event ideas', question_count: 2, submission_count: 31, panel_count: 0 },
        ],
        guildMembers: [], viewerName: demo.user.globalName, viewerId: demo.user.id, botName: 'CertiFried Utility',
    }, {
        alt: 'The Forms page: a staff application with three questions (checkboxes, a dropdown and a paragraph), and below them where to post it.',
        guides: ['forms'], height: 980,
        prepare: { fn: async () => {
            document.querySelector('.fx-list-item').click();
            await new Promise((r) => setTimeout(r, 900));
            const top = document.querySelector('#fx-questions-title').getBoundingClientRect().top + window.scrollY - 90;
            window.scrollTo(0, Math.max(0, top));
            document.querySelectorAll('.cf-toasts').forEach((n) => { n.style.display = 'none'; });
        } },
    });
}
