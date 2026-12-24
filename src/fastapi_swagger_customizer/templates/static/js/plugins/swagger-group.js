/**
 * Обработчик для группировки тегов с точками в Swagger UI
 *
 * Исправления проблемы "не работает при 32 открытых группах":
 *  1. try/catch + console.error — видно реальную ошибку.
 *  2. safeInsertBefore — защита от NotFoundError при гонке с init().
 *  3. init() не удаляет контейнеры — устранена гонка.
 *  4. setTimeout(0) вместо requestAnimationFrame в observer.
 *  5. hasUnprocessedDotTags() — прямой обход вместо [data-tag*="."].
 *  6. data-tag НЕ переименовывается (оригинал в data-original-tag) —
 *     устранён бесконечный цикл "переименовали → Swagger UI сбросил".
 *  7. Диагностические логи (убрать после проверки).
 */
(function() {
    'use strict';

    // ---------- Состояние ----------

    const containerRegistry = new Map();
    let isProcessing = false;
    let pendingRerun = false;
    let observer = null;
    let observerTarget = null;
    let debounceTimer = null;

    // ---------- Утилиты ----------

    function debounce(fn, ms) {
        return function() {
            clearTimeout(debounceTimer);
            debounceTimer = setTimeout(fn, ms);
        };
    }

    const ARROW_SVG = `
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" class="arrow" width="20" height="20" aria-hidden="true" focusable="false">
            <path fill="currentColor" d="M 17.418 14.908 C 17.69 15.176 18.127 15.176 18.397 14.908 C 18.667 14.64 18.668 14.207 18.397 13.939 L 10.489 6.109 C 10.219 5.841 9.782 5.841 9.51 6.109 L 1.602 13.939 C 1.332 14.207 1.332 14.64 1.602 14.908 C 1.873 15.176 2.311 15.176 2.581 14.908 L 10 7.767 L 17.418 14.908 Z"></path>
        </svg>`;

    function makeExpandButton(isNested) {
        const button = document.createElement('button');
        button.setAttribute('aria-expanded', 'true');
        button.className = 'expand-operation';
        button.title = 'Collapse operation';
        if (isNested) {
            button.style.cssText = 'background:none!important;border:none!important;cursor:pointer!important;padding:0 5px!important;opacity:.6!important';
        }
        button.innerHTML = ARROW_SVG;
        return button;
    }

    function makeCount(text, isNested) {
        const count = document.createElement('small');
        count.textContent = ` ${text}`;
        count.style.cssText = `font-size:${isNested ? 11 : 12}px;color:#999;margin-left:4px;`;
        return count;
    }

    function attachToggle(section, header, button) {
        header.addEventListener('click', function(e) {
            e.stopPropagation();
            const isOpen = section.classList.contains('is-open');
            const contentEl = section.querySelector('.no-margin');
            const arrow = this.querySelector('.arrow');

            if (isOpen) {
                section.classList.remove('is-open');
                if (contentEl) contentEl.style.display = 'none';
                this.setAttribute('data-is-open', 'false');
                button.setAttribute('aria-expanded', 'false');
                if (arrow) arrow.style.transform = 'rotate(0deg)';
            } else {
                section.classList.add('is-open');
                if (contentEl) contentEl.style.display = 'block';
                this.setAttribute('data-is-open', 'true');
                button.setAttribute('aria-expanded', 'true');
                if (arrow) arrow.style.transform = 'rotate(180deg)';
            }
        });
    }

    function directChildren(parent, predicate) {
        const result = [];
        for (let node = parent.firstElementChild; node; node = node.nextElementSibling) {
            if (!predicate || predicate(node)) result.push(node);
        }
        return result;
    }

    function isTagSection(node) {
        return node.classList && node.classList.contains('opblock-tag-section');
    }

    function cssEscape(str) {
        if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(str);
        return str.replace(/["\\]/g, '\\$&');
    }

    // Безопасная вставка: не падает, если refNode не ребёнок parent,
    // или если newNode уже в parent.
    function safeInsertBefore(parent, newNode, refNode) {
        if (!parent || !newNode) return false;
        if (newNode.parentNode === parent) return true;
        if (!refNode || refNode.parentNode !== parent) {
            parent.appendChild(newNode);
            return true;
        }
        parent.insertBefore(newNode, refNode);
        return true;
    }

    // ---------- Создание / преобразование контейнеров ----------

    function createContainer(fullPath, displayName, tags, isNested) {
        const container = document.createElement('div');
        container.className = 'opblock-tag-section is-open';
        container.dataset.prefix = fullPath;
        container.dataset.fullPath = fullPath;

        const header = document.createElement('h3');
        header.className = 'opblock-tag no-desc';
        header.id = `operations-tag-${fullPath.replace(/\./g, '_')}`;
        // data-tag = полное имя (не трогаем — Swagger UI его не сбрасывает,
        // потому что мы его не переименовываем у оригинальных тегов)
        header.setAttribute('data-tag', fullPath);
        header.setAttribute('data-original-tag', fullPath);
        header.setAttribute('data-full-path', fullPath);
        header.setAttribute('data-is-open', 'true');
        if (isNested) {
            header.style.cssText = 'font-size:14px!important;padding:5px 0!important;margin:0!important;background:none!important;border:none!important';
        }

        const link = document.createElement('a');
        link.className = 'nostyle';
        link.href = `#/${displayName}`;
        const span = document.createElement('span');
        span.textContent = displayName;
        link.appendChild(span);

        const count = makeCount(tags.length, isNested);
        const button = makeExpandButton(isNested);

        header.appendChild(link);
        header.appendChild(count);
        header.appendChild(button);
        container.appendChild(header);

        const content = document.createElement('div');
        content.className = 'no-margin';
        if (isNested) {
            content.style.cssText = 'margin-left:30px!important;border-left:2px solid #e0e0e0!important;padding-left:15px!important';
        }

        const tagsContainer = document.createElement('div');
        tagsContainer.className = 'operation-tag-content';
        content.appendChild(tagsContainer);
        container.appendChild(content);

        attachToggle(container, header, button);
        containerRegistry.set(fullPath, container);
        return container;
    }

    // Преобразование обычного тега в контейнер (in-place).
    // ВАЖНО: data-tag НЕ меняем — оригинал сохраняем в data-original-tag.
    // Отображение (span.textContent, link.href) — меняем.
    function convertOrdinaryToContainer(section, tagEl, fullPath, displayName, tags, isNested) {
        section.dataset.prefix = fullPath;
        section.dataset.fullPath = fullPath;

        // Сохраняем оригинал, если ещё не сохранён
        if (!tagEl.getAttribute('data-original-tag')) {
            tagEl.setAttribute('data-original-tag', tagEl.getAttribute('data-tag') || fullPath);
        }
        // data-tag оставляем как есть (полное имя) — Swagger UI его не трогает,
        // потому что мы не переименовываем. Группировка работает по data-full-path.
        tagEl.setAttribute('data-full-path', fullPath);

        let count = tagEl.querySelector('small');
        if (count) {
            count.textContent = ` ${tags.length}`;
        } else {
            count = makeCount(tags.length, isNested);
            tagEl.appendChild(count);
        }

        let content = section.querySelector('.no-margin');
        if (!content) {
            content = document.createElement('div');
            content.className = 'no-margin';
            section.appendChild(content);
        }
        if (isNested) {
            content.style.cssText = 'margin-left:30px!important;border-left:2px solid #e0e0e0!important;padding-left:15px!important';
        }

        let tagsContainer = content.querySelector('.operation-tag-content');
        if (!tagsContainer) {
            tagsContainer = document.createElement('div');
            tagsContainer.className = 'operation-tag-content';
            content.appendChild(tagsContainer);
        }

        let button = tagEl.querySelector('.expand-operation');
        if (!button) {
            button = makeExpandButton(isNested);
            tagEl.appendChild(button);
        }

        section.classList.add('is-open');
        tagEl.setAttribute('data-is-open', 'true');

        // Меняем только отображение
        const link = tagEl.querySelector('a.nostyle');
        if (link) {
            link.href = `#/${displayName}`;
            const span = link.querySelector('span');
            if (span) span.textContent = displayName;
        }

        attachToggle(section, tagEl, button);
        containerRegistry.set(fullPath, section);
        return section;
    }

    // ---------- Перемещение тегов в контейнер (батч) ----------
    // ВАЖНО: data-tag НЕ переименовываем. Меняем только отображение.
    // Это устраняет бесконечный цикл "переименовали → Swagger UI сбросил".

    function moveTagsIntoContainer(tags, container) {
        const targetContent = container.querySelector('.operation-tag-content');
        if (!targetContent) return;

        const fragment = document.createDocumentFragment();
        for (let i = 0; i < tags.length; i++) {
            const tag = tags[i];

            // Сохраняем оригинал (один раз)
            if (!tag.tagEl.getAttribute('data-original-tag')) {
                tag.tagEl.setAttribute('data-original-tag', tag.name);
            }

            // Отображаемое имя — без первого сегмента
            const displayName = tag.parts.slice(1).join('.');

            // data-full-path — для навигации/поиска (не трогает Swagger UI)
            tag.tagEl.setAttribute('data-full-path', tag.name);

            // data-tag НЕ трогаем — оставляем полное имя с точкой,
            // чтобы Swagger UI не "сбрасывал" его при перерисовке.
            // Наш observer ищет необработанные теги по data-original-tag,
            // а не по data-tag (см. hasUnprocessedDotTags).

            const link = tag.tagEl.querySelector('a.nostyle');
            if (link) {
                link.href = `#/${displayName}`;
                const span = link.querySelector('span');
                if (span) span.textContent = displayName;
            }

            fragment.appendChild(tag.section);
        }
        targetContent.appendChild(fragment);
    }

    // ---------- Проверка "есть ли необработанные теги" ----------

    // Прямой обход .opblock-tag — надёжнее, чем [data-tag*="."].
    // Необработанным считаем тег, у которого data-tag содержит точку
    // И ЕЩЁ НЕ установлен data-full-path (т.е. мы его не трогали).
    // Если data-full-path установлен — тег уже обработан (даже если
    // data-tag всё ещё с точкой — мы его не переименовываем).
    function hasUnprocessedDotTags() {
        const tags = document.querySelectorAll('.opblock-tag');
        for (let i = 0; i < tags.length; i++) {
            const el = tags[i];
            const tagName = el.getAttribute('data-tag');
            if (!tagName || tagName.indexOf('.') === -1) continue;
            // Если уже обработан — пропускаем
            if (el.getAttribute('data-full-path')) continue;
            // Если это контейнер, который мы создали (data-prefix на родителе) — пропускаем
            const section = el.closest('.opblock-tag-section');
            if (section && section.dataset.prefix) continue;
            return true;
        }
        return false;
    }

    // ---------- Основная обработка ----------

    function processTags() {
        if (isProcessing) {
            pendingRerun = true;
            return;
        }

        const tagSections = document.querySelectorAll('.opblock-tag-section');
        if (tagSections.length === 0) {
            setTimeout(processTags, 50);
            return;
        }

        isProcessing = true;
        pendingRerun = false;
        if (observer) observer.disconnect();

        try {
            // 1. Собираем все теги с точками, которые ещё не обработаны
            const tagsWithDots = [];
            tagSections.forEach(section => {
                const tagEl = section.querySelector('.opblock-tag');
                if (!tagEl) return;

                // Пропускаем уже обработанные (data-full-path установлен)
                if (tagEl.getAttribute('data-full-path')) return;

                const tagName = tagEl.getAttribute('data-tag');
                if (!tagName || tagName.indexOf('.') === -1) return;

                // Пропускаем наши собственные контейнеры
                if (section.dataset.prefix) return;

                tagsWithDots.push({
                    name: tagName,
                    section: section,
                    tagEl: tagEl,
                    parts: tagName.split('.')
                });
            });

            if (tagsWithDots.length === 0) {
                return;
            }

            // 2. Группируем по первому сегменту
            const groups = new Map();
            tagsWithDots.forEach(tag => {
                const prefix = tag.parts[0];
                if (!groups.has(prefix)) groups.set(prefix, []);
                groups.get(prefix).push(tag);
            });

            // 3. Обрабатываем группы первого уровня
            groups.forEach((tags, prefix) => {
                let container = containerRegistry.get(prefix);

                if (!container) {
                    // Ищем обычный тег с таким именем (без точки)
                    const ordinary = document.querySelector(
                        `.opblock-tag[data-tag="${cssEscape(prefix)}"]`
                    );
                    if (ordinary && !(ordinary.getAttribute('data-tag') || '').includes('.')) {
                        const ordinarySection = ordinary.closest('.opblock-tag-section');
                        if (ordinarySection) {
                            container = convertOrdinaryToContainer(
                                ordinarySection, ordinary, prefix, prefix, tags, false
                            );
                        }
                    }
                    if (!container) {
                        container = createContainer(prefix, prefix, tags, false);
                        const firstTag = tags[0];
                        if (firstTag && firstTag.section.parentNode) {
                            safeInsertBefore(firstTag.section.parentNode, container, firstTag.section);
                        }
                    }
                }

                moveTagsIntoContainer(tags, container);
            });

            // 4. BFS по уровням вложенности
            const initialContainers = [];
            groups.forEach((_, prefix) => {
                const c = containerRegistry.get(prefix);
                if (c) initialContainers.push(c);
            });
            processAllLevels(initialContainers);

        } catch (e) {
            // Видно реальную ошибку — не молчим
            console.error('processTags error:', e, e && e.stack);
        } finally {
            isProcessing = false;
            if (observer && observerTarget) {
                observer.observe(observerTarget, { childList: true, subtree: true });
            }
            if (pendingRerun) {
                pendingRerun = false;
                setTimeout(processTags, 0);
            }
        }
    }

    // BFS: обрабатываем все уровни вложенности за один синхронный проход.
    function processAllLevels(initialContainers) {
        let queue = initialContainers.slice();
        const MAX_DEPTH = 20;
        let depth = 0;

        while (queue.length > 0 && depth < MAX_DEPTH) {
            const nextQueue = [];

            for (let i = 0; i < queue.length; i++) {
                const container = queue[i];
                const contentContainer = container.querySelector('.operation-tag-content');
                if (!contentContainer) continue;

                const childSections = directChildren(contentContainer, isTagSection);
                const nestedTags = [];

                for (let j = 0; j < childSections.length; j++) {
                    const section = childSections[j];
                    const tagEl = section.querySelector('.opblock-tag');
                    if (!tagEl) continue;

                    // Пропускаем уже обработанные
                    if (tagEl.getAttribute('data-full-path')) continue;

                    const tagName = tagEl.getAttribute('data-tag');
                    if (!tagName || tagName.indexOf('.') === -1) continue;

                    nestedTags.push({
                        name: tagName,
                        section: section,
                        tagEl: tagEl,
                        parts: tagName.split('.')
                    });
                }

                if (nestedTags.length === 0) continue;

                const nestedGroups = new Map();
                nestedTags.forEach(tag => {
                    const prefix = tag.parts[0];
                    if (!nestedGroups.has(prefix)) nestedGroups.set(prefix, []);
                    nestedGroups.get(prefix).push(tag);
                });

                const parentFullPath = container.dataset.fullPath || container.dataset.prefix;

                nestedGroups.forEach((tags, prefix) => {
                    const fullPath = `${parentFullPath}.${prefix}`;
                    let nestedContainer = containerRegistry.get(fullPath);

                    if (!nestedContainer) {
                        // Ищем обычный тег-«однофамильца» среди прямых детей
                        let existingOrdinary = null;
                        for (let j = 0; j < childSections.length; j++) {
                            const s = childSections[j];
                            const tEl = s.querySelector('.opblock-tag');
                            if (tEl && tEl.getAttribute('data-tag') === prefix) {
                                existingOrdinary = { section: s, tagEl: tEl };
                                break;
                            }
                        }

                        if (existingOrdinary) {
                            nestedContainer = convertOrdinaryToContainer(
                                existingOrdinary.section,
                                existingOrdinary.tagEl,
                                fullPath,
                                prefix,
                                tags,
                                true
                            );
                            const firstTag = tags[0];
                            if (firstTag && firstTag.section.parentNode) {
                                safeInsertBefore(firstTag.section.parentNode, nestedContainer, firstTag.section);
                            }
                        } else {
                            nestedContainer = createContainer(fullPath, prefix, tags, true);
                            const firstTag = tags[0];
                            if (firstTag && firstTag.section.parentNode) {
                                safeInsertBefore(firstTag.section.parentNode, nestedContainer, firstTag.section);
                            }
                        }
                    }

                    moveTagsIntoContainer(tags, nestedContainer);
                    nextQueue.push(nestedContainer);
                });
            }

            queue = nextQueue;
            depth++;
        }
    }

    // ---------- Инициализация ----------

    function init() {
        containerRegistry.clear();
        // НЕ удаляем контейнеры — пусть processTags их переиспользует.
        // Удаление в init() — источник гонки: если processTags уже работает,
        // remove() вырывает узлы у него из-под ног.
        setTimeout(processTags, 0);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    // ---------- MutationObserver с debounce + защитой от лавины ----------

    observerTarget = document.getElementById('swagger-ui');

    if (observerTarget) {
        observer = new MutationObserver(debounce(() => {
            if (isProcessing) {
                pendingRerun = true;
                return;
            }

            if (hasUnprocessedDotTags()) {
                // setTimeout(0), а не rAF — rAF не гарантирует выполнение,
                // если кадр не рисуется (при 32+ открытых группах Swagger UI
                // может занимать весь кадр).
                setTimeout(processTags, 0);
            }
        }, 150));

        observer.observe(observerTarget, { childList: true, subtree: true });
    }

})();