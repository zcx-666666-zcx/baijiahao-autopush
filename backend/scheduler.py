"""Durable generation scheduler. Run one or more processes; claims are transactional."""
import logging
import time
from datetime import timedelta

from sqlalchemy import select, update

from backend.models import Article, Base, GenerationPlan, GenerationRun, SessionLocal, engine, now

logger = logging.getLogger("generation-scheduler")


def claim_due():
    with SessionLocal() as db:
        candidates = db.scalars(select(GenerationPlan).where(
            GenerationPlan.enabled.is_(True), GenerationPlan.running.is_(False),
            GenerationPlan.next_run_at <= now()).order_by(GenerationPlan.next_run_at).limit(50)).all()
        for plan in candidates:
            slot = plan.next_run_at
            next_run = max(slot + timedelta(minutes=plan.interval_minutes), now() + timedelta(minutes=plan.interval_minutes))
            claimed = db.execute(update(GenerationPlan).where(
                GenerationPlan.id == plan.id, GenerationPlan.enabled.is_(True),
                GenerationPlan.running.is_(False), GenerationPlan.next_run_at == slot,
            ).values(running=True, next_run_at=next_run, last_error="", updated_at=now()))
            if claimed.rowcount != 1:
                db.rollback()
                continue
            run = GenerationRun(plan_id=plan.id, user_id=plan.user_id, slot=slot)
            db.add(run)
            db.commit()
            return run.id
    return None


def process_run(run_id):
    from generation import generate_article
    with SessionLocal() as db:
        run = db.get(GenerationRun, run_id)
        plan = db.get(GenerationPlan, run.plan_id) if run else None
        if not run or not plan or run.status != "running" or plan.user_id != run.user_id:
            return
        data = {"topic": plan.topic, "facts": plan.facts, "style": plan.style}
        model_name = plan.model
        user_id = run.user_id
    try:
        from backend.model_config import get_model_config
        with SessionLocal() as db:
            model = get_model_config(db, user_id, model_name)
        result = generate_article(data, model)
        with SessionLocal() as db:
            run = db.get(GenerationRun, run_id)
            plan = db.get(GenerationPlan, run.plan_id)
            changed = db.execute(update(GenerationRun).where(GenerationRun.id == run_id, GenerationRun.status == "running")
                                 .values(status="finishing", updated_at=now()))
            if changed.rowcount != 1:
                db.rollback()
                return
            if not plan.enabled:
                run.status = "cancelled"
            else:
                article = Article(user_id=user_id, title=result["title"], body=result["body"],
                                  facts=data["facts"], asset_ids=[])
                db.add(article)
                db.flush()
                run.article_id = article.id
                run.status = "completed"
            run.updated_at = now()
            plan.running = False
            plan.updated_at = now()
            db.commit()
    except Exception:
        logger.error("generation failed for run %s", run_id)
        with SessionLocal() as db:
            run = db.get(GenerationRun, run_id)
            if run and run.status == "running":
                plan = db.get(GenerationPlan, run.plan_id)
                run.status = "failed"
                run.error = "生成失败，请检查服务端模型配置后重新启用计划"
                run.updated_at = now()
                plan.last_error = run.error
                plan.enabled = False
                plan.running = False
                plan.updated_at = now()
                db.commit()


def main():
    logging.basicConfig(level=logging.INFO)
    Base.metadata.create_all(engine)
    while True:
        try:
            run = claim_due()
            if run:
                process_run(run)
            else:
                time.sleep(10)
        except Exception:
            logger.exception("generation scheduler encountered an error")
            time.sleep(10)


if __name__ == "__main__":
    main()
