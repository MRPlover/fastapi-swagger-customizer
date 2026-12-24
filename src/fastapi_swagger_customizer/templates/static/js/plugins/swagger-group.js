/**
 * Обработчик для группировки тегов с точками в Swagger UI
 *
 * Ключевые исправления проблемы "не работает при открытых группах":
 *  1. Флаг isProcessing + pendingRerun — устраняет лавину параллельных processTags.
 *  2. observer.disconnect() на время работы — наши мутации не триггерят observer.
 *  3. :scope > заменён на прямой обход детей — O(children) вместо O(subtree).
 *  4. BFS-очередь по уровням вместо рекурсии с setTimeout(300) — O(N) вместо O(N²).
 *  5. querySelector вместо querySelectorAll в observer — ранний выход.
 *  6. DocumentFragment для батч-перемещения тегов — один reflow на группу.
 *  7. containerRegistry — O(1) поиск контейнера, без пересканирования DOM.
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

    // Единый обработчик сворачивания/разворачивания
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

    // Прямой обход детей (замена :scope > — быстрее и не обходит поддерево)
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

    // ---------- Создание / преобразование контейнеров ----------

    function createContainer(fullPath, displayName, tags, isNested) {
        const container = document.createElement('div');
        container.className = 'opblock-tag-section is-open';
        container.dataset.prefix = fullPath;
        container.dataset.fullPath = fullPath;

        const header = document.createElement('h3');
        header.className = 'opblock-tag no-desc';
        header.id = `operations-tag-${fullPath.replace(/\./g, '_')}`;
        header.setAttribute('data-tag', displayName);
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

    // Преобразование обычного тега в контейнер (in-place)
    function convertOrdinaryToContainer(section, tagEl, fullPath, displayName, tags, isNested) {
        section.dataset.prefix = fullPath;
        section.dataset.fullPath = fullPath;
        tagEl.setAttribute('data-tag', displayName);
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

        // Обновляем ссылку/span на displayName (для вложенных — только последний сегмент)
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

    function moveTagsIntoContainer(tags, container) {
        const targetContent = container.querySelector('.operation-tag-content');
        if (!targetContent) return;

        const fragment = document.createDocumentFragment();
        for (let i = 0; i < tags.length; i++) {
            const tag = tags[i];
            const newName = tag.parts.slice(1).join('.');
            tag.tagEl.setAttribute('data-tag', newName);

            const link = tag.tagEl.querySelector('a.nostyle');
            if (link) {
                link.href = `#/${newName}`;
                const span = link.querySelector('span');
                if (span) span.textContent = newName;
            }
            fragment.appendChild(tag.section);
        }
        targetContent.appendChild(fragment);
    }

    // ---------- Основная обработка ----------

    function processTags() {
        if (isProcessing) {
            pendingRerun = true;
            return;
        }

        const tagSections = document.querySelectorAll('.opblock-tag-section');
        if (tagSections.length === 0) {
            // Ждём рендера через rAF, а не setTimeout(300)
            requestAnimationFrame(processTags);
            return;
        }

        isProcessing = true;
        pendingRerun = false;
        if (observer) observer.disconnect();

        try {
            // 1. Собираем все теги с точками
            const tagsWithDots = [];
            tagSections.forEach(section => {
                const tagEl = section.querySelector('.opblock-tag');
                if (!tagEl) return;
                const tagName = tagEl.getAttribute('data-tag');
                if (!tagName || !tagName.includes('.')) return;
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
                    // Ищем обычный тег с таким именем (точечный запрос, не всё дерево)
                    const ordinary = document.querySelector(
                        `.opblock-tag[data-tag="${cssEscape(prefix)}"]`
                    );
                    if (ordinary && !ordinary.getAttribute('data-tag').includes('.')) {
                        const ordinarySection = ordinary.closest('.opblock-tag-section');
                        container = convertOrdinaryToContainer(
                            ordinarySection, ordinary, prefix, prefix, tags, false
                        );
                    } else {
                        container = createContainer(prefix, prefix, tags, false);
                        const firstTag = tags[0];
                        if (firstTag && firstTag.section.parentNode) {
                            firstTag.section.parentNode.insertBefore(container, firstTag.section);
                        }
                    }
                }

                moveTagsIntoContainer(tags, container);
            });

            // 4. BFS по уровням вложенности — один синхронный проход
            processAllLevels(Array.from(groups.keys()).map(p => containerRegistry.get(p)).filter(Boolean));

        } finally {
            isProcessing = false;
            if (observer && observerTarget) {
                observer.observe(observerTarget, { childList: true, subtree: true });
            }
            if (pendingRerun) {
                pendingRerun = false;
                requestAnimationFrame(processTags);
            }
        }
    }

    // BFS: обрабатываем все уровни вложенности за один синхронный проход.
    // Никаких setTimeout на каждый уровень. O(N) вместо O(N²).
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

                // Прямые дети-секции — быстрый обход
                const childSections = directChildren(contentContainer, isTagSection);
                const nestedTags = [];

                for (let j = 0; j < childSections.length; j++) {
                    const section = childSections[j];
                    const tagEl = section.querySelector('.opblock-tag');
                    if (!tagEl) continue;
                    const tagName = tagEl.getAttribute('data-tag');
                    if (!tagName || !tagName.includes('.')) continue;
                    nestedTags.push({
                        name: tagName,
                        section: section,
                        tagEl: tagEl,
                        parts: tagName.split('.')
                    });
                }

                if (nestedTags.length === 0) continue;

                // Группируем вложенные по первому сегменту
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
                                prefix,          // отображаем только последний сегмент
                                tags,
                                true
                            );
                            const firstTag = tags[0];
                            if (firstTag && firstTag.section.parentNode) {
                                firstTag.section.parentNode.insertBefore(nestedContainer, firstTag.section);
                            }
                        } else {
                            nestedContainer = createContainer(fullPath, prefix, tags, true);
                            const firstTag = tags[0];
                            if (firstTag && firstTag.section.parentNode) {
                                firstTag.section.parentNode.insertBefore(nestedContainer, firstTag.section);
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

    // CSS.escape с фолбэком (на случай очень старых браузеров)
    function cssEscape(str) {
        if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(str);
        return str.replace(/["\\]/g, '\\$&');
    }

    // ---------- Инициализация ----------

    function init() {
        containerRegistry.clear();
        // Удаляем только наши контейнеры
        document.querySelectorAll('.opblock-tag-section[data-prefix]').forEach(el => el.remove());
        requestAnimationFrame(processTags);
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
            // Если идёт обработка — не запускаем параллельно, а помечаем перезапуск
            if (isProcessing) {
                pendingRerun = true;
                return;
            }

            // Дешёвая проверка: есть ли необработанные теги с точкой.
            // querySelector останавливается на первом совпадении — O(1) в среднем.
            const dotTag = document.querySelector('.opblock-tag[data-tag*="."]');
            if (dotTag) {
                requestAnimationFrame(processTags);
            }
        }, 150));

        observer.observe(observerTarget, { childList: true, subtree: true });
    }

})();