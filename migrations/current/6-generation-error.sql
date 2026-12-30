-- generation_error is shown in the browser, and older failures stored the database error there.
update app_public.monthly_payments
   set generation_error = 'Lessons were not created'
 where generation_error <> 'Lessons were not created';
